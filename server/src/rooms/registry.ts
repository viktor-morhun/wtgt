import { freeze, isPlayable, type Release } from '@wtgt/shared';
import type { Catalog } from '../catalog/anilibria';
import type { Db } from '../db';
import { recordProgress } from '../db/progress';
import {
  addChat,
  createRoom,
  ensureRoom,
  recentChat,
  saveRoomState,
  visitRoom,
  type RoomState,
} from '../db/rooms';
import { setName } from '../db/viewers';
import { CHAT_HISTORY, Hub, type Client, type HubStore } from './hub';

type Options = {
  /** пустая комната живёт в памяти столько, потом выгружается (состояние остаётся в базе) */
  emptyTtlMs?: number;
  /** не больше стольких комнат в памяти одновременно */
  max?: number;
  /** столько комната ждёт зрителя, у которого грузится видео */
  waitMs?: number;
};

type Room = { hub: Hub; timer?: ReturnType<typeof setTimeout> };

export type Log = (err: unknown, msg: string) => void;

/**
 * Живые комнаты: код → сессия в памяти. Комната открывается из базы (последнее состояние и чат),
 * пустая выгружается из памяти через emptyTtlMs; в базе она остаётся, и по ссылке продолжится оттуда же.
 */
export class Rooms {
  private readonly rooms = new Map<string, Room>();
  /** комнаты, которые сейчас читаются из базы: одновременные заходы ждут одну загрузку */
  private readonly opening = new Map<string, Promise<Room | null>>();
  private readonly emptyTtlMs: number;
  private readonly max: number;
  private readonly waitMs: number | undefined;

  constructor(
    private readonly db: Db,
    private readonly catalog: Catalog,
    private readonly defaultAlias: string | null,
    private readonly log: Log,
    { emptyTtlMs = 30 * 60_000, max = 500, waitMs }: Options = {},
  ) {
    this.emptyTtlMs = emptyTtlMs;
    this.max = max;
    this.waitMs = waitMs;
  }

  /** комнат в памяти */
  get size(): number {
    return this.rooms.size;
  }

  has(code: string): boolean {
    return this.rooms.has(code);
  }

  hub(code: string): Hub | undefined {
    return this.rooms.get(code)?.hub;
  }

  /** Новая комната: пустая или сразу с тайтлом (и с серии и времени — продолжить из истории). */
  async create(
    createdBy: string | null,
    start?: { release: Release; episodeId?: string; position?: number },
  ): Promise<string> {
    const code = await createRoom(this.db, createdBy, this.initialState());
    if (start) {
      const room = await this.load(code);
      room?.hub.start(start.release, start.episodeId, start.position);
      await room?.hub.flush();
    }
    return code;
  }

  /** Подключить клиента (открыв комнату из базы при необходимости); null — неверный код или нет мест. */
  async join(code: string, client: Client, viewerId: string | null): Promise<Hub | null> {
    const room = await this.load(code);
    if (!room) return null;
    clearTimeout(room.timer);
    room.timer = undefined;
    room.hub.join(client, viewerId);
    return room.hub;
  }

  leave(code: string, client: Client): void {
    const room = this.rooms.get(code);
    if (!room) return;
    room.hub.leave(client);
    if (room.hub.size === 0) this.scheduleUnload(code, room);
  }

  /** Состояние живой комнаты на сейчас; null — комнаты нет в памяти (тогда оно в базе). */
  live(code: string): RoomState | null {
    const s = this.rooms.get(code)?.hub.session;
    if (!s) return null;
    return {
      alias: s.alias,
      episodeId: s.episodeId,
      position: freeze(s, Date.now()).position,
      rate: s.rate,
      dub: s.dub,
    };
  }

  /** Сервер выключается: все комнаты — в базу. */
  async close(): Promise<void> {
    await Promise.all([...this.rooms.values()].map((r) => (clearTimeout(r.timer), r.hub.close())));
    this.rooms.clear();
  }

  private initialState(): RoomState {
    return { alias: this.defaultAlias, episodeId: null, position: 0, rate: 1, dub: null };
  }

  /** Комната в памяти (открыв её из базы при необходимости); null — неверный код или нет мест. */
  async ensure(code: string): Promise<Hub | null> {
    return (await this.load(code))?.hub ?? null;
  }

  private load(code: string): Promise<Room | null> {
    const live = this.rooms.get(code);
    if (live) return Promise.resolve(live);
    let p = this.opening.get(code);
    if (!p) {
      p = this.open(code).finally(() => this.opening.delete(code));
      this.opening.set(code, p);
    }
    return p;
  }

  private async open(code: string): Promise<Room | null> {
    if (this.rooms.size >= this.max) return null;
    const saved = await ensureRoom(this.db, code);
    if (!saved) return null;
    const chat = await recentChat(this.db, code, CHAT_HISTORY);
    // комнаты без тайтла с прошлых времён получают тайтл по умолчанию (если он задан)
    const state = saved.alias ? saved : { ...saved, alias: this.defaultAlias };
    const hub = new Hub({ catalog: this.catalog, store: this.store(code), state, chat, waitMs: this.waitMs });
    const room: Room = { hub };
    this.rooms.set(code, room);
    // открыли, но так никто и не зашёл — тоже выгружаем
    this.scheduleUnload(code, room);
    return room;
  }

  private store(code: string): HubStore {
    const { db, catalog, log } = this;
    return {
      saveState: (state) => saveRoomState(db, code, state),
      addChat: (m) => addChat(db, { roomCode: code, ...m }),
      async recordProgress(viewerIds, { alias, episodeId, position, dub }) {
        try {
          const release = await catalog.get(alias);
          const ep = release.episodes.find((e) => e.id === episodeId);
          if (!ep) return;
          await recordProgress(db, viewerIds, {
            alias,
            title: release.title,
            poster: release.poster,
            episodeId,
            ordinal: ep.ordinal,
            position,
            duration: ep.duration,
            dub,
            episodesCount: release.episodes.filter(isPlayable).length,
          });
        } catch (err) {
          log(err, 'не записался прогресс зрителей');
        }
      },
      visit: (viewerId) =>
        void visitRoom(db, viewerId, code).catch((err) => log(err, 'не записался заход в комнату')),
      rename: (viewerId, name) =>
        void setName(db, viewerId, name).catch((err) => log(err, 'не сохранился ник')),
      log,
    };
  }

  private scheduleUnload(code: string, room: Room): void {
    clearTimeout(room.timer);
    room.timer = setTimeout(() => {
      if (room.hub.size !== 0 || this.rooms.get(code) !== room) return;
      this.rooms.delete(code);
      void room.hub.close();
    }, this.emptyTtlMs);
    room.timer.unref?.();
  }
}
