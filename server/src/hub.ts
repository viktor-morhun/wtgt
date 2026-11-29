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
import { CatalogError, type Catalog } from './anilibria';
import type { SavedRoom } from './store';

export type Client = { send(msg: ServerMessage): void };
type Peer = {
  id: string;
  name: string | null;
  /** когда отправлял последние сообщения чата */
  sent: number[];
  /** у зрителя грузится видео */
  waiting: boolean;
};

/** Позиция паузы от клиента берётся, если она не дальше этого от расчётной (design D4). */
const PAUSE_TRUST_S = 2;
/** Столько последних сообщений чата помнит комната и отдаёт входящим. */
const CHAT_HISTORY = 100;
/** Не больше CHAT_BURST сообщений за CHAT_WINDOW_MS от одного соединения. */
const CHAT_BURST = 5;
const CHAT_WINDOW_MS = 5_000;
/** Комната ждёт отстающего зрителя не дольше этого, потом играет дальше без него. */
const WAIT_MS = 5_000;
/** После ожидания столько не ждём снова: зритель с плохой связью не должен дёргать всех каждую секунду. */
const WAIT_COOLDOWN_MS = 3_000;
const WAIT_COOLDOWN_TIMEOUT_MS = 20_000;

/** Сессия просмотра одной комнаты: состояние в памяти, рассылка всем подключённым. */
export class Hub {
  session: Session;
  private readonly clients = new Map<Client, Peer>();
  private nextId = 1;
  private chat: ChatMessage[] = [];
  private nextChatId = 1;
  /** в комнате ещё никто ничего не менял — можно восстановить серию и время, сохранённые у зрителя */
  private pristine = true;
  /** на какой момент (часы сервера) известно состояние без изменений от зрителей: сохранённое или restore */
  private knownAt = -1;
  /** когда в последний раз менялась сессия или в комнате кто-то был */
  private seenAt: number;
  /** ждём загрузки у кого-то: пауза с этой version, по таймеру — играем дальше */
  private hold: { version: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private holdAgainAt = 0;

  constructor(
    private readonly catalog: Catalog,
    defaultAlias: string | null,
    private readonly now: () => number = Date.now,
    private readonly waitMs = WAIT_MS,
  ) {
    this.session = {
      alias: defaultAlias,
      episodeId: null,
      paused: true,
      position: 0,
      anchor: now(),
      rate: 1,
      dub: null,
      version: 0,
    };
    this.seenAt = now();
  }

  /**
   * Комнату удалили (пустая, перезапуск сервера), а её последнее состояние сохранено — начинаем с него
   * на паузе. Зритель может прислать restore новее (смотрел с другого устройства, пока сервер не знал).
   */
  seed(saved: SavedRoom['session'], at: number): void {
    this.session = { ...this.session, ...saved, paused: true, anchor: this.now() };
    this.knownAt = at;
    this.seenAt = at;
  }

  /**
   * Последнее состояние для сохранения: позиция на сейчас, на паузе; null — тайтла ещё нет.
   * at — на какой момент оно актуально: пока зрители ничего не нажимали, это время восстановленного
   * (зашёл и вышел со старым прогрессом — свежее он от этого не становится), иначе — сейчас
   * или когда ушёл последний.
   */
  snapshot(): Omit<SavedRoom, 'code'> | null {
    const { alias, episodeId, rate, dub } = this.session;
    if (!episodeId || !alias) return null;
    const now = this.now();
    const at = this.pristine ? Math.max(0, this.knownAt) : this.clients.size ? now : this.seenAt;
    return { session: { alias, episodeId, position: freeze(this.session, now).position, rate, dub }, at };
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
    this.commit({ ...this.session, ...this.at(first), position: 0, paused: true }, 'release', null, false);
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

  join(client: Client): void {
    this.seenAt = this.now();
    this.clients.set(client, { id: String(this.nextId++), name: null, sent: [], waiting: false });
    client.send({ type: 'state', session: this.session, cause: 'join', by: null });
    this.sendMembers(client);
    client.send({ type: 'chat', messages: this.chat, history: true });
    void this.ensureEpisode();
  }

  leave(client: Client): void {
    if (!this.clients.delete(client)) return;
    this.seenAt = this.now();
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
        this.broadcastMembers();
        return;
      case 'ping':
        client.send({ type: 'pong', t0: msg.t0, server: this.now() });
        return;
      case 'release':
        return this.switchRelease(client, msg.input, by);
      case 'chat':
        return this.say(client, peer, msg.text);
      case 'restore':
        return this.restore(msg);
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

  /** Сообщение в чат: только представившимся и не чаще CHAT_BURST за CHAT_WINDOW_MS. */
  private say(client: Client, peer: Peer, text: string): void {
    if (!peer.name) return this.error(client, 'bad_request', 'Сначала представься');
    const now = this.now();
    peer.sent = peer.sent.filter((t) => now - t < CHAT_WINDOW_MS);
    if (peer.sent.length >= CHAT_BURST) return this.error(client, 'too_fast', 'Слишком часто');
    peer.sent.push(now);
    const message: ChatMessage = { id: this.nextChatId++, fromId: peer.id, from: peer.name, text, at: now };
    this.chat = [...this.chat, message].slice(-CHAT_HISTORY);
    this.broadcast({ type: 'chat', messages: [message], history: false });
  }

  /**
   * Комнату пересоздали (перезапуск сервера, пустая удалилась), а у зрителя сохранены серия и время —
   * продолжаем с них на паузе. Если в комнате уже что-то меняли, сохранённое не нужно; из нескольких
   * сохранённых (сервер, разные устройства) берём самое свежее по at — старое устройство не откатывает
   * прогресс, набранный на другом.
   */
  private async restore(msg: Extract<ClientMessage, { type: 'restore' }>): Promise<void> {
    const at = msg.at ?? 0;
    const fresher = () => this.pristine && at > this.knownAt;
    if (!fresher()) return;
    let release: Release;
    try {
      release = await this.catalog.get(msg.alias);
    } catch {
      return;
    }
    const ep = release.episodes.find((e) => e.id === msg.episodeId);
    if (!ep || !isPlayable(ep) || !fresher()) return;
    const position = ep.duration > 0 ? Math.min(msg.position, ep.duration) : msg.position;
    this.knownAt = at;
    this.commit(
      {
        ...this.session,
        alias: release.alias,
        ...this.at(ep, msg.dub ?? null),
        position,
        paused: true,
        rate: msg.rate,
        anchor: this.now(),
      },
      'restore',
      null,
      // restore — не действие зрителя: более свежий restore ещё может его заменить
      false,
    );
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

  /** touched = false — изменение не от зрителей (первая серия при старте), восстановление ещё возможно */
  private commit(next: Session, cause: Cause, by: string | null, touched = true): void {
    if (touched) this.pristine = false;
    // кто-то нажал сам, пока ждали загрузки, — ожидание больше не наше
    if (this.hold && cause !== 'wait') {
      clearTimeout(this.hold.timer);
      this.hold = null;
    }
    this.session = { ...next, version: this.session.version + 1 };
    this.broadcast({ type: 'state', session: this.session, cause, by });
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
