import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { isRoomCode, rateSchema, type Rate } from '@wtgt/shared';

/** Последнее состояние комнаты: что смотрели и где остановились; at — на какой момент (часы сервера). */
export type SavedRoom = {
  code: string;
  session: { alias: string; episodeId: string; position: number; rate: Rate; dub: string | null };
  at: number;
};

/** Где лежат состояния комнат между перезапусками сервера. */
export type RoomStore = { load(): SavedRoom[]; save(rooms: SavedRoom[]): void };

const savedSchema = z.object({
  code: z.string().refine(isRoomCode),
  session: z.object({
    alias: z.string().min(1),
    episodeId: z.string().min(1),
    position: z.number().finite().min(0),
    rate: rateSchema,
    dub: z.string().nullable(),
  }),
  at: z.number().finite().min(0),
});

/** Комнаты в JSON-файле: пишется целиком через временный файл, битые записи при чтении пропускаются. */
export function fileStore(path: string): RoomStore {
  return {
    load() {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(path, 'utf8'));
      } catch {
        return [];
      }
      const list = (raw as { rooms?: unknown } | null)?.rooms;
      return (Array.isArray(list) ? list : []).flatMap((x) => {
        const r = savedSchema.safeParse(x);
        return r.success ? [r.data] : [];
      });
    },
    save(rooms) {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, rooms }));
      renameSync(tmp, path);
    },
  };
}
