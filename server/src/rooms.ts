import { isRoomCode, newRoomCode } from '@wtgt/shared';
import type { Catalog } from './anilibria';
import { Hub, type Client } from './hub';
import type { RoomStore, SavedRoom } from './store';

type Options = {
  /** пустая комната живёт столько, потом удаляется (spec rooms) */
  emptyTtlMs?: number;
  max?: number;
  /** столько комната ждёт зрителя, у которого грузится видео */
  waitMs?: number;
  /** куда сохранять последние состояния комнат, чтобы они пережили перезапуск сервера */
  store?: RoomStore;
  /** столько помним состояние удалённой комнаты */
  keepMs?: number;
  /** не больше стольких сохранённых комнат (самые старые забываются) */
  keepMax?: number;
  /** как часто сохранять в store */
  saveEveryMs?: number;
};

type Room = { hub: Hub; timer?: ReturnType<typeof setTimeout> };

/** Комнаты в памяти: код → сессия. Неизвестный код создаёт комнату заново (design D10). */
export class Rooms {
  private readonly rooms = new Map<string, Room>();
  private readonly emptyTtlMs: number;
  private readonly max: number;
  private readonly waitMs: number | undefined;
  /** удалённые комнаты: код → последнее состояние — по нему комната продолжится, когда в неё вернутся */
  private readonly saved = new Map<string, SavedRoom>();
  private readonly store: RoomStore | undefined;
  private readonly keepMs: number;
  private readonly keepMax: number;
  private lastSaved = '';
  private saveTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly catalog: Catalog,
    private readonly defaultAlias: string | null,
    {
      emptyTtlMs = 30 * 60_000,
      max = 200,
      waitMs,
      store,
      keepMs = 30 * 24 * 3600_000,
      keepMax = 5_000,
      saveEveryMs = 30_000,
    }: Options = {},
  ) {
    this.store = store;
    this.keepMs = keepMs;
    this.keepMax = keepMax;
    for (const r of store?.load() ?? []) this.keep(r);
    if (store) {
      this.saveTimer = setInterval(() => this.flush(), saveEveryMs);
      this.saveTimer.unref?.();
    }
    this.waitMs = waitMs;
    this.emptyTtlMs = emptyTtlMs;
    this.max = max;
  }

  get size(): number {
    return this.rooms.size;
  }

  has(code: string): boolean {
    return this.rooms.has(code);
  }

  hub(code: string): Hub | undefined {
    return this.rooms.get(code)?.hub;
  }

  /** Новая комната со свободным кодом; null — достигнут лимит. */
  create(): string | null {
    if (this.rooms.size >= this.max) return null;
    let code = newRoomCode();
    while (this.rooms.has(code) || this.saved.has(code)) code = newRoomCode();
    this.open(code);
    return code;
  }

  /** Подключить клиента к комнате (создав её по коду при необходимости); null — неверный код или лимит. */
  join(code: string, client: Client): Hub | null {
    if (!isRoomCode(code)) return null;
    const room = this.rooms.get(code) ?? (this.rooms.size < this.max ? this.open(code) : null);
    if (!room) return null;
    clearTimeout(room.timer);
    room.timer = undefined;
    room.hub.join(client);
    return room.hub;
  }

  leave(code: string, client: Client): void {
    const room = this.rooms.get(code);
    if (!room) return;
    room.hub.leave(client);
    if (room.hub.size === 0) this.scheduleCleanup(code, room);
  }

  /** Последнее известное состояние комнаты: живой или сохранённой; null — не знаем такой. */
  progress(code: string): SavedRoom | null {
    const hub = this.rooms.get(code)?.hub;
    const snap = hub?.snapshot();
    if (snap) return { code, ...snap };
    return hub ? null : (this.saved.get(code) ?? null);
  }

  /** Сохранить всё и остановиться (сервер выключается). */
  close(): void {
    clearInterval(this.saveTimer);
    this.flush();
    for (const room of this.rooms.values()) clearTimeout(room.timer);
    this.rooms.clear();
  }

  /** Живые комнаты и удалённые — в store, если что-то поменялось. */
  flush(): void {
    if (!this.store) return;
    const live = [...this.rooms].flatMap(([code]) => {
      const p = this.progress(code);
      return p ? [p] : [];
    });
    const all = [...live, ...this.saved.values()]
      .sort((a, b) => b.at - a.at)
      .slice(0, this.keepMax)
      .map(({ code, session: { alias, episodeId, position, rate, dub }, at }) => ({
        code,
        session: { alias, episodeId, position, rate, dub },
        at,
      }));
    const json = JSON.stringify(all);
    if (json === this.lastSaved) return;
    try {
      this.store.save(all);
      this.lastSaved = json;
    } catch {
      // диск недоступен — попробуем в следующий раз, комнаты в памяти целы
    }
  }

  /** Запомнить состояние удалённой комнаты; старые и лишние забываем. */
  private keep(r: SavedRoom): void {
    if (Date.now() - r.at > this.keepMs) return;
    this.saved.delete(r.code);
    this.saved.set(r.code, r);
    while (this.saved.size > this.keepMax) this.saved.delete(this.saved.keys().next().value!);
  }

  private open(code: string): Room {
    const room: Room = { hub: new Hub(this.catalog, this.defaultAlias, Date.now, this.waitMs) };
    const saved = this.saved.get(code);
    if (saved && Date.now() - saved.at <= this.keepMs) room.hub.seed(saved.session, saved.at);
    this.saved.delete(code);
    this.rooms.set(code, room);
    void room.hub.ensureEpisode();
    // комнату создали, но так никто и не зашёл — тоже убираем
    this.scheduleCleanup(code, room);
    return room;
  }

  private scheduleCleanup(code: string, room: Room): void {
    clearTimeout(room.timer);
    room.timer = setTimeout(() => {
      if (room.hub.size !== 0 || this.rooms.get(code) !== room) return;
      // комнату удаляем, а где в ней остановились — помним: вернутся — продолжат с того же места
      const p = this.progress(code);
      this.rooms.delete(code);
      if (p) this.keep(p);
    }, this.emptyTtlMs);
    room.timer.unref?.();
  }
}
