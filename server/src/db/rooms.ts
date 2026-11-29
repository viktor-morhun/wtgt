import { and, desc, eq, sql } from 'drizzle-orm';
import { isRoomCode, newRoomCode, type ChatMessage, type Rate } from '@wtgt/shared';
import type { Db } from './index';
import { chatMessages, rooms, viewerRooms } from './schema';

/** Что смотрят в комнате и где остановились — то, что переживает перезапуск сервера. */
export type RoomState = {
  alias: string | null;
  episodeId: string | null;
  position: number;
  rate: Rate;
  dub: string | null;
};

/** Новая комната со свободным кодом. */
export async function createRoom(db: Db, createdBy: string | null, state?: RoomState): Promise<string> {
  for (;;) {
    const code = newRoomCode();
    const [row] = await db
      .insert(rooms)
      .values({ code, createdBy, ...state })
      .onConflictDoNothing()
      .returning({ code: rooms.code });
    if (row) return row.code;
  }
}

/** Комната по коду; нет — создаём (ссылки на комнаты не умирают). null — неверный код. */
export async function ensureRoom(db: Db, code: string): Promise<RoomState | null> {
  if (!isRoomCode(code)) return null;
  await db.insert(rooms).values({ code }).onConflictDoNothing();
  const [row] = await db
    .select({
      alias: rooms.alias,
      episodeId: rooms.episodeId,
      position: rooms.position,
      rate: rooms.rate,
      dub: rooms.dub,
    })
    .from(rooms)
    .where(eq(rooms.code, code));
  return row ? { ...row, rate: row.rate as Rate } : null;
}

export async function saveRoomState(db: Db, code: string, state: RoomState): Promise<void> {
  await db
    .update(rooms)
    .set({ ...state, activeAt: sql`now()` })
    .where(eq(rooms.code, code));
}

/** Зритель зашёл в комнату — она попадает в его «Комнаты». */
export async function visitRoom(db: Db, viewerId: string, code: string): Promise<void> {
  await db
    .insert(viewerRooms)
    .values({ viewerId, roomCode: code })
    .onConflictDoUpdate({
      target: [viewerRooms.viewerId, viewerRooms.roomCode],
      set: { lastVisitAt: sql`now()` },
    });
}

export async function forgetRoom(db: Db, viewerId: string, code: string): Promise<void> {
  await db.delete(viewerRooms).where(and(eq(viewerRooms.viewerId, viewerId), eq(viewerRooms.roomCode, code)));
}

/** Комнаты зрителя, недавние первыми, с последним состоянием каждой. */
export async function viewerRoomList(db: Db, viewerId: string, limit = 30) {
  return db
    .select({
      code: rooms.code,
      alias: rooms.alias,
      episodeId: rooms.episodeId,
      position: rooms.position,
      lastVisitAt: viewerRooms.lastVisitAt,
    })
    .from(viewerRooms)
    .innerJoin(rooms, eq(rooms.code, viewerRooms.roomCode))
    .where(eq(viewerRooms.viewerId, viewerId))
    .orderBy(desc(viewerRooms.lastVisitAt))
    .limit(limit);
}

/** Последние сообщения чата — по порядку. */
export async function recentChat(db: Db, code: string, limit: number): Promise<ChatMessage[]> {
  const rows = await db
    .select()
    .from(chatMessages)
    .where(eq(chatMessages.roomCode, code))
    .orderBy(desc(chatMessages.id))
    .limit(limit);
  return rows.reverse().map((m) => ({
    id: m.id,
    fromId: m.viewerId ?? '',
    from: m.author,
    text: m.body,
    at: m.createdAt.getTime(),
  }));
}

export async function addChat(
  db: Db,
  m: { roomCode: string; viewerId: string | null; author: string; body: string },
): Promise<{ id: number; at: number }> {
  const [row] = await db
    .insert(chatMessages)
    .values(m)
    .returning({ id: chatMessages.id, createdAt: chatMessages.createdAt });
  return { id: row!.id, at: row!.createdAt.getTime() };
}
