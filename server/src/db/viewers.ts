import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, lt, sql } from 'drizzle-orm';
import { newRoomCode, type Me } from '@wtgt/shared';
import type { Db, Tx } from './index';
import {
  chatMessages,
  episodeProgress,
  linkCodes,
  rooms,
  sessions,
  viewerRooms,
  viewers,
  watchProgress,
} from './schema';

/** Код связи устройств живёт столько. */
export const LINK_TTL_MS = 10 * 60_000;
/** last_seen_at обновляем не чаще этого — не пишем в базу на каждый запрос. */
const SEEN_EVERY = '1 hour';

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Зритель по токену из куки; null — нет такой сессии. */
export async function viewerBySession(db: Db, token: string): Promise<Me | null> {
  const hash = hashToken(token);
  const [row] = await db
    .select({ id: viewers.id, name: viewers.name })
    .from(sessions)
    .innerJoin(viewers, eq(viewers.id, sessions.viewerId))
    .where(eq(sessions.tokenHash, hash));
  if (!row) return null;
  await db
    .update(sessions)
    .set({ lastSeenAt: sql`now()` })
    .where(
      and(
        eq(sessions.tokenHash, hash),
        lt(sessions.lastSeenAt, sql`now() - interval '${sql.raw(SEEN_EVERY)}'`),
      ),
    );
  return row;
}

/** Новый зритель и сессия этого устройства; токен — в куку, в базе только его хэш. */
export async function createViewer(db: Db): Promise<{ token: string; me: Me }> {
  const token = randomBytes(32).toString('base64url');
  return db.transaction(async (tx) => {
    const [v] = await tx.insert(viewers).values({}).returning({ id: viewers.id, name: viewers.name });
    await tx.insert(sessions).values({ tokenHash: hashToken(token), viewerId: v!.id });
    return { token, me: v! };
  });
}

export async function setName(db: Db, viewerId: string, name: string): Promise<void> {
  await db
    .update(viewers)
    .set({ name, lastSeenAt: sql`now()` })
    .where(eq(viewers.id, viewerId));
}

/** Код, чтобы связать ещё одно устройство с этим зрителем. */
export async function createLinkCode(db: Db, viewerId: string): Promise<{ code: string; expiresAt: Date }> {
  const expiresAt = new Date(Date.now() + LINK_TTL_MS);
  for (;;) {
    const code = newRoomCode();
    const [row] = await db
      .insert(linkCodes)
      .values({ code, viewerId, expiresAt })
      .onConflictDoNothing()
      .returning();
    if (row) return { code, expiresAt };
  }
}

/**
 * Связать это устройство со зрителем по коду: всё, что этот зритель успел посмотреть, переходит к тому
 * (из двух записей одного тайтла — свежая, доли серий — наибольшие), все его сессии — тоже.
 * null — код не найден или устарел.
 */
export async function redeemLinkCode(db: Db, code: string, currentId: string): Promise<Me | null> {
  return db.transaction(async (tx) => {
    const [link] = await tx
      .select()
      .from(linkCodes)
      .where(and(eq(linkCodes.code, code), gt(linkCodes.expiresAt, sql`now()`)));
    if (!link) return null;
    const target = link.viewerId;
    if (target !== currentId) await mergeViewer(tx, currentId, target);
    const [me] = await tx
      .select({ id: viewers.id, name: viewers.name })
      .from(viewers)
      .where(eq(viewers.id, target));
    return me ?? null;
  });
}

async function mergeViewer(db: Tx, from: string, to: string): Promise<void> {
  await db.execute(sql`
    insert into ${viewerRooms} (viewer_id, room_code, last_visit_at)
    select ${to}, room_code, last_visit_at from ${viewerRooms} where viewer_id = ${from}
    on conflict (viewer_id, room_code) do update
      set last_visit_at = greatest(${viewerRooms.lastVisitAt}, excluded.last_visit_at)`);
  await db.execute(sql`
    insert into ${watchProgress}
      (viewer_id, alias, title, poster, episode_id, ordinal, position, duration, dub, episodes_count, updated_at)
    select ${to}, alias, title, poster, episode_id, ordinal, position, duration, dub, episodes_count, updated_at
      from ${watchProgress} where viewer_id = ${from}
    on conflict (viewer_id, alias) do update set
      title = excluded.title, poster = excluded.poster, episode_id = excluded.episode_id,
      ordinal = excluded.ordinal, position = excluded.position, duration = excluded.duration,
      dub = excluded.dub, episodes_count = excluded.episodes_count, updated_at = excluded.updated_at
      where ${watchProgress.updatedAt} < excluded.updated_at`);
  await db.execute(sql`
    insert into ${episodeProgress} (viewer_id, alias, episode_id, fraction, updated_at)
    select ${to}, alias, episode_id, fraction, updated_at from ${episodeProgress} where viewer_id = ${from}
    on conflict (viewer_id, alias, episode_id) do update
      set fraction = greatest(${episodeProgress.fraction}, excluded.fraction),
          updated_at = greatest(${episodeProgress.updatedAt}, excluded.updated_at)`);
  await db.update(sessions).set({ viewerId: to }).where(eq(sessions.viewerId, from));
  await db.update(chatMessages).set({ viewerId: to }).where(eq(chatMessages.viewerId, from));
  await db.update(rooms).set({ createdBy: to }).where(eq(rooms.createdBy, from));
  // ник: у того, к кому присоединились, своего нет — берём этот
  await db.execute(sql`
    update ${viewers} set name = coalesce(${viewers.name}, (select name from ${viewers} where id = ${from}))
    where id = ${to}`);
  await db.delete(viewers).where(eq(viewers.id, from));
}
