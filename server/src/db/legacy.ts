import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { DIRECT_URL_MAX, isRoomCode, RATES } from '@wtgt/shared';
import type { Db } from './index';
import { episodeProgress, rooms, viewerRooms, watchProgress } from './schema';

/**
 * Комнаты и история, которые раньше хранились только в браузере (localStorage): при первом заходе
 * новый клиент присылает их сюда, и они становятся серверными. Битые записи пропускаются.
 */
const num = z.number().finite().min(0);
const legacyRoom = z.object({
  code: z.string().refine(isRoomCode),
  alias: z
    .string()
    .min(1)
    .max(DIRECT_URL_MAX + 10),
  episodeId: z.string().min(1).max(100),
  position: num.max(24 * 3600),
  rate: z.number().refine((r) => (RATES as readonly number[]).includes(r)),
  dub: z.string().max(200).nullish(),
  at: num,
});
const legacyTitle = z.object({
  alias: z
    .string()
    .min(1)
    .max(DIRECT_URL_MAX + 10),
  title: z.string().max(300),
  poster: z.string().max(1000).nullish(),
  episodeId: z.string().min(1).max(100),
  ordinal: num,
  position: num.max(24 * 3600),
  duration: num.max(24 * 3600),
  dub: z.string().max(200).nullish(),
  at: num,
  count: z.number().int().min(0).nullish(),
  seen: z.record(z.string().max(100), z.number().min(0).max(1)).optional(),
});

export const legacySchema = z.object({
  rooms: z.array(z.unknown()).max(50).default([]),
  history: z.array(z.unknown()).max(100).default([]),
});

const each = <T>(schema: z.ZodType<T>, list: unknown[]): T[] =>
  list.flatMap((x) => {
    const r = schema.safeParse(x);
    return r.success ? [r.data] : [];
  });
const date = (ms: number) => new Date(Math.min(ms, Date.now()));

/** Влить старые данные браузера; из двух записей — свежая. Возвращает, сколько записей принято. */
export async function importLegacy(
  db: Db,
  viewerId: string,
  data: z.infer<typeof legacySchema>,
): Promise<number> {
  const roomList = each(legacyRoom, data.rooms);
  const titles = each(legacyTitle, data.history);
  await db.transaction(async (tx) => {
    for (const r of roomList) {
      // комнаты, которой ещё нет в базе, — с последним состоянием из браузера
      await tx
        .insert(rooms)
        .values({
          code: r.code,
          alias: r.alias,
          episodeId: r.episodeId,
          position: r.position,
          rate: r.rate,
          dub: r.dub ?? null,
          activeAt: date(r.at),
        })
        .onConflictDoNothing();
      await tx
        .insert(viewerRooms)
        .values({ viewerId, roomCode: r.code, lastVisitAt: date(r.at) })
        .onConflictDoUpdate({
          target: [viewerRooms.viewerId, viewerRooms.roomCode],
          set: { lastVisitAt: sql`greatest(${viewerRooms.lastVisitAt}, excluded.last_visit_at)` },
        });
    }
    for (const t of titles) {
      await tx
        .insert(watchProgress)
        .values({
          viewerId,
          alias: t.alias,
          title: t.title,
          poster: t.poster ?? null,
          episodeId: t.episodeId,
          ordinal: t.ordinal,
          position: t.position,
          duration: t.duration,
          dub: t.dub ?? null,
          episodesCount: t.count ?? null,
          updatedAt: date(t.at),
        })
        .onConflictDoUpdate({
          target: [watchProgress.viewerId, watchProgress.alias],
          set: {
            episodeId: sql`excluded.episode_id`,
            ordinal: sql`excluded.ordinal`,
            position: sql`excluded.position`,
            duration: sql`excluded.duration`,
            dub: sql`excluded.dub`,
            episodesCount: sql`excluded.episodes_count`,
            updatedAt: sql`excluded.updated_at`,
          },
          setWhere: sql`${watchProgress.updatedAt} < excluded.updated_at`,
        });
      const seen = Object.entries(t.seen ?? {}).filter(([, f]) => f > 0);
      if (seen.length) {
        await tx
          .insert(episodeProgress)
          .values(seen.map(([episodeId, fraction]) => ({ viewerId, alias: t.alias, episodeId, fraction })))
          .onConflictDoUpdate({
            target: [episodeProgress.viewerId, episodeProgress.alias, episodeProgress.episodeId],
            set: { fraction: sql`greatest(${episodeProgress.fraction}, excluded.fraction)` },
          });
      }
    }
  });
  return roomList.length + titles.length;
}
