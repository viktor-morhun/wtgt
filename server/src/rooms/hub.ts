import {
  freeze,
  isPlayable,
  parseAlias,
  pickDub,
  type Cause,
  type ChatMessage,
  type ClientMessage,
  type Episode,
  type ErrorCode,
  type Member,
  type Release,
  type ServerMessage,
  type Session,
} from '@wtgt/shared';
import { CatalogError, type Catalog } from '../catalog/anilibria';
import type { RoomState } from '../db/rooms';

export type Client = { send(msg: ServerMessage): void };
type Peer = {
  /** id соединения — для списка участников */
  id: string;
  /** зритель по куке сессии; null — без куки (например, старая вкладка) */
  viewerId: string | null;
  name: string | null;
  /** когда отправлял последние сообщения чата */
  sent: number[];
  /** у зрителя грузится видео */
  waiting: boolean;
};

/** Куда комната сохраняет себя: состояние, чат и прогресс зрителей (реализация — в реестре комнат, база). */
export type HubStore = {
  saveState(state: RoomState): Promise<void>;
  addChat(m: { viewerId: string | null; author: string; body: string }): Promise<{ id: number; at: number }>;
  recordProgress(
    viewerIds: string[],
    p: { alias: string; episodeId: string; position: number; dub: string | null },
  ): Promise<void>;
  /** зритель зашёл — комната попадает в его «Комнаты» */
  visit(viewerId: string): void;
  /** зритель сменил ник */
  rename(viewerId: string, name: string): void;
  log(err: unknown, msg: string): void;
};

/** Позиция паузы от клиента берётся, если она не дальше этого от расчётной (design D4). */
const PAUSE_TRUST_S = 2;
/** Столько последних сообщений чата помнит комната и отдаёт входящим. */
export const CHAT_HISTORY = 100;
/** Не больше CHAT_BURST сообщений за CHAT_WINDOW_MS от одного соединения. */
const CHAT_BURST = 5;
const CHAT_WINDOW_MS = 5_000;
/** Комната ждёт отстающего зрителя не дольше этого, потом играет дальше без него. */
const WAIT_MS = 5_000;
/** После ожидания столько не ждём снова: зритель с плохой связью не должен дёргать всех каждую секунду. */
const WAIT_COOLDOWN_MS = 3_000;
const WAIT_COOLDOWN_TIMEOUT_MS = 20_000;
/** Состояние комнаты пишется в базу не чаще этого. */
const SAVE_DEBOUNCE_MS = 1_000;
/** Пока смотрят, прогресс зрителей пишется в историю так часто. */
const PROGRESS_MS = 15_000;

type Options = {
  catalog: Catalog;
  store: HubStore;
  /** с чего комната начинается: сохранённое в базе состояние */
  state: RoomState;
  /** последние сообщения чата из базы */
  chat?: ChatMessage[];
  now?: () => number;
  waitMs?: number;
};

/**
 * Сессия просмотра одной комнаты: живое состояние в памяти, рассылка всем подключённым.
 * Каждое изменение сохраняется в базу, прогресс смотрящих — в их историю.
 */
export class Hub {
  session: Session;
  private readonly catalog: Catalog;
  private readonly store: HubStore;
  private readonly now: () => number;
  private readonly waitMs: number;
  private readonly clients = new Map<Client, Peer>();
  private nextId = 1;
  private chat: ChatMessage[];
  /** ждём загрузки у кого-то: пауза с этой version, по таймеру — играем дальше */
  private hold: { version: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private holdAgainAt = 0;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** сообщения чата пишутся в базу по одному — в том порядке, в каком пришли */
  private chatQueue: Promise<void> = Promise.resolve();
  private readonly progressTimer: ReturnType<typeof setInterval>;

  constructor({ catalog, store, state, chat = [], now = Date.now, waitMs = WAIT_MS }: Options) {
    this.catalog = catalog;
    this.store = store;
    this.now = now;
    this.waitMs = waitMs;
    this.chat = chat;
    // после перезапуска сервера — на паузе: никто не смотрит, пока кто-нибудь не нажмёт
    this.session = { ...state, paused: true, anchor: now(), version: 0 };
    this.progressTimer = setInterval(() => !this.session.paused && this.recordAll(), PROGRESS_MS);
    this.progressTimer.unref?.();
  }

  /** подключённые, включая ещё не представившихся */
  get size(): number {
    return this.clients.size;
  }

  get members(): Member[] {
    return [...this.clients.values()].flatMap((p) => (p.name ? [{ id: p.id, name: p.name }] : []));
  }

  /** Подставить первую серию, если релиз ещё не загружался (старт при недоступной AniLibria). */
  async ensureEpisode(): Promise<void> {
    const alias = this.session.alias;
    if (this.session.episodeId || !alias) return;
    let release: Release;
    try {
      release = await this.catalog.get(alias);
    } catch {
      return;
    }
    const first = release.episodes.find(isPlayable);
    if (!first || this.session.episodeId || this.session.alias !== alias) return;
    this.commit({ ...this.session, ...this.at(first), position: 0, paused: true }, 'release', null);
  }

  /** Комнату создали сразу с тайтлом: с первой серии или с серии и времени из истории зрителя. */
  start(release: Release, episodeId?: string, position = 0): void {
    const picked = release.episodes.find((e) => e.id === episodeId && isPlayable(e));
    const ep = picked ?? release.episodes.find(isPlayable);
    if (!ep) return;
    const at = picked && ep.duration > 0 ? Math.min(position, ep.duration) : picked ? position : 0;
    this.commit(
      {
        ...this.session,
        alias: release.alias,
        ...this.at(ep),
        position: at,
        paused: true,
        anchor: this.now(),
      },
      'release',
      null,
    );
  }

  join(client: Client, viewerId: string | null): void {
    this.clients.set(client, { id: String(this.nextId++), viewerId, name: null, sent: [], waiting: false });
    if (viewerId) this.store.visit(viewerId);
    client.send({ type: 'state', session: this.session, cause: 'join', by: null });
    this.sendMembers(client);
    client.send({ type: 'chat', messages: this.chat, history: true });
    void this.ensureEpisode();
  }

  leave(client: Client): void {
    const peer = this.clients.get(client);
    if (!peer) return;
    // где он остановился — в его историю
    if (peer.name && peer.viewerId) this.record([peer.viewerId]);
    this.clients.delete(client);
    this.endHoldIfReady();
    // никого не осталось — ставим на паузу, чтобы при возвращении не убежать на полсерии вперёд
    if (this.clients.size === 0 && !this.session.paused) {
      this.commit({ ...freeze(this.session, this.now()), paused: true }, 'pause', null);
    }
    this.broadcastMembers();
  }

  async handle(client: Client, msg: ClientMessage): Promise<void> {
    const peer = this.clients.get(client);
    if (!peer) return;
    const s = this.session;
    const by = peer.name;
    switch (msg.type) {
      case 'hello':
        peer.name = msg.name;
        if (peer.viewerId) this.store.rename(peer.viewerId, msg.name);
        this.broadcastMembers();
        return;
      case 'ping':
        client.send({ type: 'pong', t0: msg.t0, server: this.now() });
        return;
      case 'release':
        return this.switchRelease(client, msg.input, by);
      case 'chat':
        this.chatQueue = this.chatQueue.then(() => this.say(client, peer, msg.text));
        return this.chatQueue;
      case 'restore':
        // устарело: прогресс комнат теперь хранит сервер
        return;
      case 'buffering':
        peer.waiting = msg.waiting;
        return msg.waiting ? this.startHold(peer) : this.endHoldIfReady();
    }
    if (!s.episodeId) return; // релиз не загружен — управлять нечем

    switch (msg.type) {
      case 'play':
        this.commit({ ...freeze(s, this.now()), paused: false }, 'play', by);
        return;
      case 'pause': {
        const f = freeze(s, this.now());
        const position = Math.abs(msg.position - f.position) <= PAUSE_TRUST_S ? msg.position : f.position;
        this.commit({ ...f, paused: true, position }, 'pause', by);
        return;
      }
      case 'seek':
        this.commit({ ...freeze(s, this.now()), position: msg.position }, 'seek', by);
        return;
      case 'rate':
        this.commit({ ...freeze(s, this.now()), rate: msg.rate }, 'rate', by);
        return;
      case 'episode': {
        const release = await this.release(client);
        if (!release) return;
        const ep = release.episodes.find((e) => e.id === msg.episodeId);
        if (!ep || !isPlayable(ep)) return this.error(client, 'bad_request', 'Серия недоступна');
        if (this.session.alias !== release.alias) return;
        this.commit(
          { ...this.session, ...this.at(ep), position: 0, paused: true, anchor: this.now() },
          'episode',
          by,
        );
        return;
      }
      case 'dub': {
        const release = await this.release(client);
        if (!release) return;
        const ep = release.episodes.find((e) => e.id === this.session.episodeId);
        if (!ep?.dubs?.some((d) => d.name === msg.dub)) {
          return this.error(client, 'bad_request', 'Нет такой озвучки');
        }
        if (this.session.dub === msg.dub) return;
        // та же позиция: озвучки одной серии почти совпадают по времени
        this.commit({ ...freeze(this.session, this.now()), dub: msg.dub }, 'dub', by);
        return;
      }
      case 'ended':
        return this.ended(msg.episodeId, msg.version);
    }
  }

  /** У зрителя грузится видео, а все смотрят — пауза для всех, пока он не догрузится (но не дольше waitMs). */
  private startHold(peer: Peer): void {
    const s = this.session;
    if (!peer.name || s.paused || !s.episodeId || this.hold || this.now() < this.holdAgainAt) return;
    this.commit({ ...freeze(s, this.now()), paused: true }, 'wait', peer.name);
    const timer = setTimeout(() => this.endHold(true), this.waitMs);
    timer.unref?.();
    this.hold = { version: this.session.version, timer };
  }

  private endHoldIfReady(): void {
    if (this.hold && ![...this.clients.values()].some((p) => p.name && p.waiting)) this.endHold(false);
  }

  /** Все загрузились или ждали слишком долго — играем дальше, если за это время никто ничего не нажал. */
  private endHold(timedOut: boolean): void {
    const hold = this.hold;
    if (!hold) return;
    clearTimeout(hold.timer);
    this.hold = null;
    this.holdAgainAt = this.now() + (timedOut ? WAIT_COOLDOWN_TIMEOUT_MS : WAIT_COOLDOWN_MS);
    if (this.session.version === hold.version) {
      this.commit({ ...this.session, paused: false, anchor: this.now() }, 'play', null);
    }
  }

  /** Сообщение в чат: только представившимся и не чаще CHAT_BURST за CHAT_WINDOW_MS; хранится в базе. */
  private async say(client: Client, peer: Peer, text: string): Promise<void> {
    if (!peer.name) return this.error(client, 'bad_request', 'Сначала представься');
    const now = this.now();
    peer.sent = peer.sent.filter((t) => now - t < CHAT_WINDOW_MS);
    if (peer.sent.length >= CHAT_BURST) return this.error(client, 'too_fast', 'Слишком часто');
    peer.sent.push(now);
    let saved: { id: number; at: number };
    try {
      saved = await this.store.addChat({ viewerId: peer.viewerId, author: peer.name, body: text });
    } catch {
      return this.error(client, 'unavailable', 'Сообщение не отправилось');
    }
    const message: ChatMessage = {
      id: saved.id,
      fromId: peer.viewerId ?? '',
      from: peer.name,
      text,
      at: saved.at,
    };
    this.chat = [...this.chat, message].slice(-CHAT_HISTORY);
    this.broadcast({ type: 'chat', messages: [message], history: false });
  }

  /** Конец серии: следующая играет сразу; дубли от других клиентов отсекаются по version. */
  private async ended(episodeId: string, version: number): Promise<void> {
    const fresh = () => this.session.episodeId === episodeId && this.session.version === version;
    const alias = this.session.alias;
    if (!fresh() || this.session.paused || !alias) return;
    let release: Release;
    try {
      release = await this.catalog.get(alias);
    } catch {
      return;
    }
    if (!fresh()) return;
    const i = release.episodes.findIndex((e) => e.id === episodeId);
    const next = release.episodes.slice(i + 1).find(isPlayable);
    const now = this.now();
    if (i >= 0 && next) {
      this.commit(
        { ...this.session, ...this.at(next), position: 0, paused: false, anchor: now },
        'next',
        null,
      );
    } else {
      const f = freeze(this.session, now);
      const duration = release.episodes[i]?.duration || f.position;
      this.commit({ ...f, paused: true, position: Math.min(f.position, duration) }, 'end', null);
    }
  }

  private async switchRelease(client: Client, input: string, by: string | null): Promise<void> {
    const alias = parseAlias(input);
    if (!alias) return this.error(client, 'not_found', 'Релиз не найден');
    let release: Release;
    try {
      release = await this.catalog.get(alias);
    } catch (e) {
      const err = e instanceof CatalogError ? e : new CatalogError('unavailable', 'Источник не отвечает');
      return this.error(client, err.code, err.message);
    }
    const first = release.episodes.find(isPlayable);
    if (!first) return this.error(client, 'not_found', 'В релизе нет доступных серий');
    this.commit(
      {
        ...this.session,
        alias: release.alias,
        episodeId: first.id,
        dub: pickDub(first, null),
        position: 0,
        paused: true,
        anchor: this.now(),
      },
      'release',
      by,
    );
  }

  private async release(client: Client): Promise<Release | null> {
    if (!this.session.alias) return null;
    try {
      return await this.catalog.get(this.session.alias);
    } catch (e) {
      const err = e instanceof CatalogError ? e : new CatalogError('unavailable', 'Источник не отвечает');
      this.error(client, err.code, err.message);
      return null;
    }
  }

  /** Серия с озвучкой: прежней, если она есть и в этой серии. */
  private at(ep: Episode, preferred = this.session.dub): Pick<Session, 'episodeId' | 'dub'> {
    return { episodeId: ep.id, dub: pickDub(ep, preferred) };
  }

  private commit(next: Session, cause: Cause, by: string | null): void {
    // кто-то нажал сам, пока ждали загрузки, — ожидание больше не наше
    if (this.hold && cause !== 'wait') {
      clearTimeout(this.hold.timer);
      this.hold = null;
    }
    this.session = { ...next, version: this.session.version + 1 };
    this.broadcast({ type: 'state', session: this.session, cause, by });
    this.persist();
    this.recordAll();
  }

  /** Состояние комнаты — в базу, не чаще раза в SAVE_DEBOUNCE_MS (серия перемоток — одна запись). */
  private persist(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => void this.flush(), SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  /** Записать состояние сейчас (комнату закрывают, сервер выключается). */
  async flush(): Promise<void> {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const { alias, episodeId, rate, dub } = this.session;
    const position = freeze(this.session, this.now()).position;
    try {
      await this.store.saveState({ alias, episodeId, position, rate, dub });
    } catch (err) {
      this.store.log(err, 'не сохранилось состояние комнаты');
    }
  }

  /** Прогресс всех, кто смотрит (представились и узнаны по куке), — в их историю. */
  private recordAll(): void {
    const ids = [...this.clients.values()].flatMap((p) => (p.name && p.viewerId ? [p.viewerId] : []));
    this.record(ids);
  }

  private record(viewerIds: string[]): void {
    const { alias, episodeId } = this.session;
    if (!viewerIds.length || !alias || !episodeId) return;
    const position = freeze(this.session, this.now()).position;
    void this.store.recordProgress([...new Set(viewerIds)], {
      alias,
      episodeId,
      position,
      dub: this.session.dub,
    });
  }

  /** Закрыть комнату: таймеры, последнее состояние — в базу. */
  async close(): Promise<void> {
    clearInterval(this.progressTimer);
    clearTimeout(this.hold?.timer);
    this.hold = null;
    await this.flush();
  }

  private error(client: Client, code: ErrorCode, message: string): void {
    client.send({ type: 'error', code, message });
  }

  private sendMembers(client: Client): void {
    const peer = this.clients.get(client);
    if (peer) client.send({ type: 'members', members: this.members, you: peer.id });
  }

  private broadcastMembers(): void {
    for (const c of this.clients.keys()) this.sendMembers(c);
  }

  private broadcast(msg: ServerMessage): void {
    for (const c of this.clients.keys()) c.send(msg);
  }
}
