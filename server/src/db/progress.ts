import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from './index';
import { episodeProgress, watchProgress } from './schema';

/** Где зритель остановился в тайтле: пишется сервером, пока он смотрит в любой комнате. */
export type Progress = {
  alias: string;
  title: string;
  poster: string | null;
  episodeId: string;
  ordinal: number;
  position: number;
  duration: number;
  dub: string | null;
  episodesCount: number | null;
};

/** Серия досмотрена, если позади столько её длительности (титры не в счёт). */
export const WATCHED = 0.9;

/** Записать прогресс зрителям: последняя серия и время, доля серии — не меньше прежней. */
export async function recordProgress(db: Db, viewerIds: string[], p: Progress): Promise<void> {
  if (!viewerIds.length) return;
  const fraction = p.duration > 0 ? Math.min(1, Math.max(0, p.position / p.duration)) : 0;
  await db.transaction(async (tx) => {
    await tx
      .insert(watchProgress)
      .values(viewerIds.map((viewerId) => ({ viewerId, ...p })))
      .onConflictDoUpdate({
        target: [watchProgress.viewerId, watchProgress.alias],
        set: {
          title: sql`excluded.title`,
          poster: sql`excluded.poster`,
          episodeId: sql`excluded.episode_id`,
          ordinal: sql`excluded.ordinal`,
          position: sql`excluded.position`,
          duration: sql`excluded.duration`,
          dub: sql`excluded.dub`,
          episodesCount: sql`excluded.episodes_count`,
          updatedAt: sql`now()`,
        },
      });
    if (fraction > 0) {
      await tx
        .insert(episodeProgress)
        .values(viewerIds.map((viewerId) => ({ viewerId, alias: p.alias, episodeId: p.episodeId, fraction })))
        .onConflictDoUpdate({
          target: [episodeProgress.viewerId, episodeProgress.alias, episodeProgress.episodeId],
          set: {
            fraction: sql`greatest(${episodeProgress.fraction}, excluded.fraction)`,
            updatedAt: sql`now()`,
          },
        });
    }
  });
}

/** История зрителя: тайтлы, недавние первыми, и сколько серий в каждом досмотрено. */
export async function history(db: Db, viewerId: string, limit = 60) {
  const rows = await db
    .select()
    .from(watchProgress)
    .where(eq(watchProgress.viewerId, viewerId))
    .orderBy(desc(watchProgress.updatedAt))
    .limit(limit);
  if (!rows.length) return [];
  const done = await db
    .select({ alias: episodeProgress.alias, n: sql<number>`count(*)::int` })
    .from(episodeProgress)
    .where(
      and(
        eq(episodeProgress.viewerId, viewerId),
        inArray(
          episodeProgress.alias,
          rows.map((r) => r.alias),
        ),
        sql`${episodeProgress.fraction} >= ${WATCHED}`,
      ),
    )
    .groupBy(episodeProgress.alias);
  const watched = new Map(done.map((d) => [d.alias, d.n]));
  return rows.map((r) => ({ ...r, watched: watched.get(r.alias) ?? 0 }));
}

/** Доли просмотренного по сериям тайтла — для отметок в списке серий. */
export async function seenEpisodes(db: Db, viewerId: string, alias: string): Promise<Record<string, number>> {
  const rows = await db
    .select({ episodeId: episodeProgress.episodeId, fraction: episodeProgress.fraction })
    .from(episodeProgress)
    .where(and(eq(episodeProgress.viewerId, viewerId), eq(episodeProgress.alias, alias)));
  return Object.fromEntries(rows.map((r) => [r.episodeId, Math.round(r.fraction * 100) / 100]));
}

export async function forgetTitle(db: Db, viewerId: string, alias: string): Promise<void> {
  await db
    .delete(watchProgress)
    .where(and(eq(watchProgress.viewerId, viewerId), eq(watchProgress.alias, alias)));
}
