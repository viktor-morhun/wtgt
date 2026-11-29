import { mkdtempSync, writeFileSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { ClientMessage, ServerMessage, Session } from '@wtgt/shared';
import { CatalogError, normalizeRelease, type Catalog } from '../src/anilibria';
import { buildApp, WS_CLOSE_NO_ROOM } from '../src/app';
import type { SavedRoom } from '../src/store';
import { normalizeYummy } from '../src/yummy';

const release = normalizeRelease(
  JSON.parse(readFileSync(new URL('./fixtures/tokyo-revengers.json', import.meta.url), 'utf8')),
);
const yummy = normalizeYummy(
  JSON.parse(readFileSync(new URL('./fixtures/yummy-devochka.json', import.meta.url), 'utf8')),
);
const okCatalog: Catalog = {
  get: async (alias) => {
    if (alias === 'tokyo-revengers') return release;
    if (alias === yummy.alias) return yummy;
    if (alias === 'other') return { ...release, alias: 'other', title: 'Другой' };
    throw new CatalogError('not_found', 'Релиз не найден');
  },
};

type Pred = (m: ServerMessage) => boolean;
type Conn = {
  send(msg: ClientMessage): void;
  /** следующее подходящее сообщение (уже пришедшее или будущее); забирает его из лога */
  next(pred: Pred, timeoutMs?: number): Promise<ServerMessage>;
  log: ServerMessage[];
  close(): void;
};

let apps: Awaited<ReturnType<typeof buildApp>>[] = [];
afterEach(async () => {
  await Promise.all(apps.map((a) => a.close()));
  apps = [];
});

async function start(catalog = okCatalog, opts: Partial<Parameters<typeof buildApp>[0]> = {}) {
  const app = await buildApp({ catalog, defaultRelease: 'tokyo-revengers', ...opts });
  apps.push(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  const http = `http://127.0.0.1:${port}`;
  const room = async () => {
    const { code } = (await (await fetch(`${http}/api/rooms`, { method: 'POST' })).json()) as {
      code: string;
    };
    await app.rooms.hub(code)!.ensureEpisode();
    return code;
  };
  return { app, http, room, url: (code: string) => `ws://127.0.0.1:${port}/ws?room=${code}` };
}

function connect(url: string): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const log: ServerMessage[] = [];
    const waiters: { pred: Pred; done: (m: ServerMessage) => void }[] = [];
    const take = (m: ServerMessage) => log.splice(log.indexOf(m), 1);
    ws.on('message', (d) => {
      const m = JSON.parse(String(d)) as ServerMessage;
      log.push(m);
      const w = waiters.find((w) => w.pred(m));
      if (w) {
        waiters.splice(waiters.indexOf(w), 1);
        take(m);
        w.done(m);
      }
    });
    ws.on('error', reject);
    ws.on('open', () =>
      resolve({
        log,
        send: (msg) => ws.send(JSON.stringify(msg)),
        close: () => ws.close(),
        next: (pred, timeoutMs = 2000) => {
          const seen = log.find(pred);
          if (seen) {
            take(seen);
            return Promise.resolve(seen);
          }
          return new Promise((done, fail) => {
            const t = setTimeout(() => fail(new Error('timeout')), timeoutMs);
            waiters.push({ pred, done: (m) => (clearTimeout(t), done(m)) });
          });
        },
      }),
    );
  });
}

const state =
  (cause?: string): Pred =>
  (m) =>
    m.type === 'state' && (!cause || m.cause === cause);
const sessionOf = (m: ServerMessage): Session => {
  if (m.type !== 'state') throw new Error(`ожидали state, пришло ${m.type}`);
  return m.session;
};
const names =
  (...expected: string[]): Pred =>
  (m) =>
    m.type === 'members' && m.members.map((x) => x.name).join(',') === expected.join(',');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('комната по WS', () => {
  it('новая комната: первая серия, пауза, 0, 1x', async () => {
    const { url, room } = await start();
    const a = await connect(url(await room()));
    expect(sessionOf(await a.next(state('join')))).toMatchObject({
      alias: 'tokyo-revengers',
      episodeId: release.episodes[0]!.id,
      paused: true,
      position: 0,
      rate: 1,
    });
    a.close();
  });

  it('ники: в members только представившиеся, смена ника видна всем', async () => {
    const { url, room } = await start();
    const code = await room();
    const a = await connect(url(code));
    const b = await connect(url(code));
    await a.next(names());
    a.send({ type: 'hello', name: '  Витя ' });
    await b.next(names('Витя'));
    b.send({ type: 'hello', name: 'Вика' });
    await a.next(names('Витя', 'Вика'));
    b.send({ type: 'hello', name: 'Виктория' });
    await a.next(names('Витя', 'Виктория'));
    b.close();
    await a.next(names('Витя'));
    a.close();
  });

  it('чат: только представившимся, рассылается всем, история новым, не чаще 5 за 5 с', async () => {
    const { url, room } = await start();
    const code = await room();
    const a = await connect(url(code));
    expect(await a.next((m) => m.type === 'chat')).toMatchObject({ messages: [], history: true });
    a.send({ type: 'chat', text: 'привет' });
    expect(await a.next((m) => m.type === 'error')).toMatchObject({ code: 'bad_request' });

    a.send({ type: 'hello', name: 'Витя' });
    await a.next(names('Витя'));
    a.send({ type: 'chat', text: '  привет  ' });
    const sent = await a.next((m) => m.type === 'chat');
    expect(sent).toMatchObject({ history: false, messages: [{ from: 'Витя', text: 'привет' }] });

    const b = await connect(url(code));
    const history = await b.next((m) => m.type === 'chat');
    expect(history).toMatchObject({ history: true, messages: [{ from: 'Витя', text: 'привет' }] });

    for (let i = 0; i < 5; i++) a.send({ type: 'chat', text: `${i}` });
    expect(await a.next((m) => m.type === 'error')).toMatchObject({ code: 'too_fast' });
    const got = [];
    for (let i = 0; i < 4; i++) got.push(await b.next((m) => m.type === 'chat'));
    expect(got.map((m) => m.type === 'chat' && m.messages[0]!.text)).toEqual(['0', '1', '2', '3']);
    a.close();
    b.close();
  });

  it('пауза от B приходит A с автором', async () => {
    const { url, room } = await start();
    const code = await room();
    const a = await connect(url(code));
    const b = await connect(url(code));
    b.send({ type: 'hello', name: 'Вика' });
    b.send({ type: 'play' });
    expect(await a.next(state('play'))).toMatchObject({ by: 'Вика' });
    b.send({ type: 'pause', position: 0.4 });
    const m = await a.next(state('pause'));
    expect(m).toMatchObject({ by: 'Вика' });
    expect(sessionOf(m).position).toBeCloseTo(0.4, 1);
    a.close();
    b.close();
  });

  it('комнаты изолированы', async () => {
    const { url, room, app } = await start();
    const [c1, c2] = [await room(), await room()];
    expect(c1).not.toBe(c2);
    const a = await connect(url(c1));
    const b = await connect(url(c2));
    a.send({ type: 'play' });
    await a.next(state('play'));
    await sleep(100);
    expect(b.log.filter(state('play'))).toHaveLength(0);
    expect(app.rooms.hub(c2)!.session.paused).toBe(true);
    a.close();
    b.close();
  });

  it('перемотка, скорость и смена серии рассылаются всем', async () => {
    const { url, room } = await start();
    const code = await room();
    const a = await connect(url(code));
    const b = await connect(url(code));
    a.send({ type: 'seek', position: 900 });
    expect(sessionOf(await b.next(state('seek'))).position).toBe(900);
    b.send({ type: 'rate', rate: 2 });
    expect(sessionOf(await a.next(state('rate'))).rate).toBe(2);
    const ep5 = release.episodes[4]!.id;
    a.send({ type: 'episode', episodeId: ep5 });
    expect(sessionOf(await b.next(state('episode')))).toMatchObject({
      episodeId: ep5,
      position: 0,
      paused: true,
      rate: 2,
    });
    a.close();
    b.close();
  });

  it('двойной ended переключает серию один раз и запускает её', async () => {
    const { url, room, app } = await start();
    const code = await room();
    const hub = app.rooms.hub(code)!;
    const a = await connect(url(code));
    const b = await connect(url(code));
    a.send({ type: 'episode', episodeId: release.episodes[2]!.id });
    await a.next(state('episode'));
    a.send({ type: 'play' });
    await a.next(state('play'));
    const { episodeId, version } = hub.session;
    a.send({ type: 'ended', episodeId: episodeId!, version });
    b.send({ type: 'ended', episodeId: episodeId!, version });
    expect(await b.next(state('next'))).toMatchObject({
      by: null,
      session: { episodeId: release.episodes[3]!.id, paused: false, position: 0 },
    });
    await sleep(100);
    expect(b.log.filter(state('next'))).toHaveLength(0);
    a.close();
    b.close();
  });

  it('конец последней серии — пауза', async () => {
    const { url, room, app } = await start();
    const code = await room();
    const hub = app.rooms.hub(code)!;
    const a = await connect(url(code));
    a.send({ type: 'episode', episodeId: release.episodes.at(-1)!.id });
    await a.next(state('episode'));
    a.send({ type: 'play' });
    await a.next(state('play'));
    a.send({ type: 'ended', episodeId: hub.session.episodeId!, version: hub.session.version });
    expect(sessionOf(await a.next(state('end'))).paused).toBe(true);
    a.close();
  });

  it('смена релиза ссылкой; неизвестный релиз — ошибка только отправителю', async () => {
    const { url, room } = await start();
    const code = await room();
    const a = await connect(url(code));
    const b = await connect(url(code));
    a.send({ type: 'release', input: 'https://anilibria.tv/release/nope.html' });
    expect(await a.next((m) => m.type === 'error')).toMatchObject({
      code: 'not_found',
      message: 'Релиз не найден',
    });
    b.send({ type: 'release', input: 'https://anilibria.tv/release/other.html' });
    expect(sessionOf(await a.next(state('release')))).toMatchObject({
      alias: 'other',
      paused: true,
      position: 0,
    });
    expect(b.log.some((m) => m.type === 'error')).toBe(false);
    a.close();
    b.close();
  });

  it('YummyAnime: озвучка общая для комнаты, сохраняется при смене серии, если она там есть', async () => {
    const { url, room } = await start();
    const code = await room();
    const a = await connect(url(code));
    const b = await connect(url(code));
    expect(sessionOf(await a.next(state('join'))).dub).toBeNull();
    a.send({
      type: 'release',
      input: 'https://old.yummyani.me/catalog/item/devochka-iz-chuzhezemya-ova-2022',
    });
    expect(sessionOf(await b.next(state('release')))).toMatchObject({
      alias: yummy.alias,
      episodeId: '1',
      dub: 'Субтитры Crunchyroll',
    });

    a.send({ type: 'seek', position: 600 });
    await b.next(state('seek'));
    b.send({ type: 'hello', name: 'Вика' });
    b.send({ type: 'dub', dub: 'Озвучка SHIZA Project' });
    const changed = await a.next(state('dub'));
    expect(changed).toMatchObject({ by: 'Вика' });
    expect(sessionOf(changed)).toMatchObject({ dub: 'Озвучка SHIZA Project', paused: true, position: 600 });

    b.send({ type: 'dub', dub: 'Озвучка из воздуха' });
    expect(await b.next((m) => m.type === 'error')).toMatchObject({ code: 'bad_request' });

    // во второй серии SHIZA нет — берётся первая доступная, и она же остаётся при возврате
    a.send({ type: 'episode', episodeId: '2' });
    expect(sessionOf(await b.next(state('episode')))).toMatchObject({ dub: 'Субтитры Crunchyroll' });
    a.send({ type: 'episode', episodeId: '1' });
    expect(sessionOf(await b.next(state('episode')))).toMatchObject({ dub: 'Субтитры Crunchyroll' });

    a.send({ type: 'release', input: 'tokyo-revengers' });
    expect(sessionOf(await b.next(state('release')))).toMatchObject({ dub: null });
    a.close();
    b.close();
  });

  it('неизвестный код создаёт комнату заново; неверный код — закрытие', async () => {
    const { url, app } = await start();
    const a = await connect(url('zzzzzz'));
    await a.next(state('join'));
    expect(app.rooms.has('zzzzzz')).toBe(true);
    a.close();
    const closed = await new Promise<number>((resolve) => {
      const ws = new WebSocket(url('NOPE'));
      ws.on('close', (code) => resolve(code));
    });
    expect(closed).toBe(WS_CLOSE_NO_ROOM);
  });

  it('restore: пересозданная комната продолжает с сохранённых серии и времени, только пока её не трогали', async () => {
    const { url, app } = await start();
    const a = await connect(url('zzzzzz'));
    await a.next(state('join'));
    await app.rooms.hub('zzzzzz')!.ensureEpisode();
    const ep5 = release.episodes[4]!.id;
    a.send({ type: 'restore', alias: 'other', episodeId: ep5, position: 600, rate: 1.5 });
    expect(await a.next(state('restore'))).toMatchObject({
      by: null,
      session: { alias: 'other', episodeId: ep5, position: 600, paused: true, rate: 1.5 },
    });
    // второй зритель со своим сохранённым временем ничего не перебивает
    const b = await connect(url('zzzzzz'));
    b.send({ type: 'restore', alias: 'tokyo-revengers', episodeId: ep5, position: 10, rate: 1 });
    await sleep(100);
    expect(b.log.filter(state('restore'))).toHaveLength(0);
    expect(app.rooms.hub('zzzzzz')!.session).toMatchObject({ alias: 'other', position: 600 });
    a.close();
    b.close();
  });

  it('restore после действий зрителей игнорируется', async () => {
    const { url, room, app } = await start();
    const code = await room();
    const a = await connect(url(code));
    a.send({ type: 'seek', position: 30 });
    await a.next(state('seek'));
    a.send({ type: 'restore', alias: 'other', episodeId: release.episodes[4]!.id, position: 600, rate: 1 });
    await sleep(100);
    expect(a.log.filter(state('restore'))).toHaveLength(0);
    expect(app.rooms.hub(code)!.session).toMatchObject({ alias: 'tokyo-revengers', position: 30 });
    a.close();
  });

  it('restore YummyAnime возвращает и озвучку; пропавшая озвучка — первая доступная', async () => {
    const { url, room } = await start();
    const a = await connect(url(await room()));
    a.send({
      type: 'restore',
      alias: yummy.alias,
      episodeId: '1',
      position: 90,
      rate: 1,
      dub: 'Озвучка Jaskier',
    });
    expect(sessionOf(await a.next(state('restore')))).toMatchObject({
      episodeId: '1',
      dub: 'Озвучка Jaskier',
    });
    const b = await connect(url(await room()));
    b.send({
      type: 'restore',
      alias: yummy.alias,
      episodeId: '2',
      position: 90,
      rate: 1,
      dub: 'Озвучка Jaskier',
    });
    expect(sessionOf(await b.next(state('restore')))).toMatchObject({ dub: 'Субтитры Crunchyroll' });
    a.close();
    b.close();
  });

  it('все ушли во время игры — пауза; пустая комната удаляется по таймауту', async () => {
    const { url, room, app } = await start(okCatalog, { rooms: { emptyTtlMs: 150 } });
    const code = await room();
    const a = await connect(url(code));
    a.send({ type: 'play' });
    await a.next(state('play'));
    a.close();
    await sleep(60);
    expect(app.rooms.hub(code)!.session.paused).toBe(true);
    await sleep(200);
    expect(app.rooms.has(code)).toBe(false);
  });

  it('ping → pong с часами сервера', async () => {
    const { url, room } = await start();
    const a = await connect(url(await room()));
    a.send({ type: 'ping', t0: 123 });
    expect(await a.next((m) => m.type === 'pong')).toMatchObject({ t0: 123 });
    a.close();
  });

  it('AniLibria недоступна: сервер жив, команды управления игнорируются', async () => {
    const { url, room, http } = await start({
      get: async () => {
        throw new CatalogError('unavailable', 'AniLibria не отвечает');
      },
    });
    expect(await (await fetch(`${http}/healthz`)).json()).toEqual({ ok: true });
    expect((await fetch(`${http}/api/release/tokyo-revengers`)).status).toBe(502);
    const a = await connect(url(await room()));
    expect(sessionOf(await a.next(state('join'))).episodeId).toBeNull();
    a.send({ type: 'play' });
    await sleep(100);
    expect(a.log.filter(state('play'))).toHaveLength(0);
    a.close();
  });
});

describe('страницы', () => {
  it('/r/<код> отдаёт index.html, неизвестный /api — 404', async () => {
    const dist = mkdtempSync(join(tmpdir(), 'wtgt-dist-'));
    writeFileSync(join(dist, 'index.html'), '<div id="root"></div>');
    const { http } = await start(okCatalog, { webDist: dist });
    const page = await fetch(`${http}/r/abcdef`);
    expect(page.status).toBe(200);
    expect(page.headers.get('cache-control')).toBe('no-cache');
    expect(await page.text()).toContain('id="root"');
    expect((await fetch(`${http}/api/nope`)).status).toBe(404);
  });
});

describe('комната без тайтла и с тайтлом сразу', () => {
  it('без DEFAULT_RELEASE комната пустая; тайтл выбирают командой release', async () => {
    const { url, http } = await start(okCatalog, { defaultRelease: null });
    const { code } = (await (await fetch(`${http}/api/rooms`, { method: 'POST' })).json()) as {
      code: string;
    };
    const a = await connect(url(code));
    expect(sessionOf(await a.next(state('join')))).toMatchObject({ alias: null, episodeId: null });
    a.send({ type: 'play' });
    await sleep(50);
    expect(a.log.filter(state('play'))).toHaveLength(0);
    a.send({ type: 'release', input: 'tokyo-revengers' });
    expect(sessionOf(await a.next(state('release')))).toMatchObject({
      alias: 'tokyo-revengers',
      episodeId: release.episodes[0]!.id,
      paused: true,
    });
    a.close();
  });

  it('пустая пересозданная комната принимает restore', async () => {
    const { url } = await start(okCatalog, { defaultRelease: null });
    const a = await connect(url('zzzzzz'));
    await a.next(state('join'));
    const ep3 = release.episodes[2]!.id;
    a.send({ type: 'restore', alias: 'tokyo-revengers', episodeId: ep3, position: 42, rate: 1 });
    expect(sessionOf(await a.next(state('restore')))).toMatchObject({ episodeId: ep3, position: 42 });
    a.close();
  });

  it('POST /api/rooms {alias, episodeId, position} — комната сразу с серии и времени', async () => {
    const { url, http } = await start(okCatalog, { defaultRelease: null });
    const ep5 = release.episodes[4]!.id;
    const res = await fetch(`${http}/api/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        alias: 'https://anilibria.tv/release/other.html',
        episodeId: ep5,
        position: 300,
      }),
    });
    const { code } = (await res.json()) as { code: string };
    const a = await connect(url(code));
    expect(sessionOf(await a.next(state('join')))).toMatchObject({
      alias: 'other',
      episodeId: ep5,
      position: 300,
      paused: true,
    });
    a.close();
  });

  it('POST /api/rooms с неизвестным тайтлом — 404, комната не создаётся', async () => {
    const { http, app } = await start(okCatalog, { defaultRelease: null });
    const res = await fetch(`${http}/api/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alias: 'nope' }),
    });
    expect(res.status).toBe(404);
    expect(app.rooms.size).toBe(0);
  });
});

describe('перенос истории', () => {
  it('POST /api/transfer → код; GET по коду (в любом регистре) отдаёт то же; чужой код — 404', async () => {
    const { http } = await start();
    const data = { rooms: [{ code: 'abcdef' }], history: [{ alias: 'tokyo-revengers' }], name: 'Вика' };
    const res = await fetch(`${http}/api/transfer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
    const { code } = (await res.json()) as { code: string };
    expect(code).toMatch(/^[a-z2-9]{6}$/);
    expect(await (await fetch(`${http}/api/transfer/${code.toUpperCase()}`)).json()).toEqual(data);
    expect((await fetch(`${http}/api/transfer/zzzzzz`)).status).toBe(404);
    const bad = await fetch(`${http}/api/transfer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rooms: 'нет' }),
    });
    expect(bad.status).toBe(400);
  });
});

describe('счётчики серий', () => {
  it('/api/counts: число доступных серий; неизвестные тайтлы пропускаются', async () => {
    const { http } = await start();
    const res = await fetch(`${http}/api/counts?alias=tokyo-revengers&alias=nope&alias=other`);
    expect(await res.json()).toEqual({ 'tokyo-revengers': 24, other: 24 });
  });
});

describe('поиск', () => {
  it('/api/search и /api/latest отдают карточки поисковика', async () => {
    const card = {
      alias: 'tokyo-revengers',
      title: 'Токийские мстители',
      poster: null,
      year: 2021,
      kind: 'ТВ',
      episodes: 24,
      source: 'AniLibria' as const,
    };
    const { http } = await start(okCatalog, {
      finder: {
        search: async (q) => (q === 'мстители' ? [card] : []),
        latest: async () => [card],
        random: async () => card,
        home: async () => ({
          banner: [card],
          shelves: [{ key: 'top', title: 'Лучшее', cards: [card] }],
          genres: [],
        }),
        genre: async (id, page) => ({ cards: id === 14 && page === 2 ? [card] : [], more: false }),
      },
    });
    expect(await (await fetch(`${http}/api/search?q=${encodeURIComponent('мстители')}`)).json()).toEqual([
      card,
    ]);
    expect(await (await fetch(`${http}/api/latest`)).json()).toEqual([card]);
    expect(await (await fetch(`${http}/api/random`)).json()).toEqual(card);
    expect(((await (await fetch(`${http}/api/home`)).json()) as { banner: unknown[] }).banner).toEqual([
      card,
    ]);
    expect(await (await fetch(`${http}/api/genre/14?page=2`)).json()).toEqual({ cards: [card], more: false });
    expect((await fetch(`${http}/api/genre/nope`)).status).toBe(404);
  });
});

describe('ждём отстающих', () => {
  async function playing(waitMs = 5_000) {
    const s = await start(okCatalog, { rooms: { waitMs } });
    const code = await s.room();
    const a = await connect(s.url(code));
    const b = await connect(s.url(code));
    a.send({ type: 'hello', name: 'Витя' });
    b.send({ type: 'hello', name: 'Вика' });
    await a.next(names('Витя', 'Вика'));
    a.send({ type: 'play' });
    await b.next(state('play'));
    await a.next(state('play'));
    return { ...s, code, a, b };
  }

  it('у Вики грузится — пауза у всех с её ником; загрузилась — играем дальше', async () => {
    const { a, b } = await playing();
    b.send({ type: 'buffering', waiting: true });
    expect(await a.next(state('wait'))).toMatchObject({ by: 'Вика', session: { paused: true } });
    b.send({ type: 'buffering', waiting: false });
    expect(await a.next(state('play'))).toMatchObject({ by: null, session: { paused: false } });
    a.close();
    b.close();
  });

  it('не дольше waitMs, потом без неё; сразу снова не ждём', async () => {
    const { a, b } = await playing(100);
    b.send({ type: 'buffering', waiting: true });
    await a.next(state('wait'));
    expect(sessionOf(await a.next(state('play'), 1000)).paused).toBe(false);
    b.send({ type: 'buffering', waiting: false });
    b.send({ type: 'buffering', waiting: true });
    await sleep(100);
    expect(a.log.filter(state('wait'))).toHaveLength(0);
    a.close();
    b.close();
  });

  it('пауза вручную во время ожидания отменяет его; без ника и на паузе не ждём', async () => {
    const { a, b, url, code } = await playing();
    b.send({ type: 'buffering', waiting: true });
    await a.next(state('wait'));
    a.send({ type: 'play' });
    await a.next(state('play'));
    a.send({ type: 'pause', position: 0 });
    await a.next(state('pause'));
    b.send({ type: 'buffering', waiting: false });
    await sleep(50);
    expect(a.log.filter(state('play'))).toHaveLength(0);
    const anon = await connect(url(code));
    a.send({ type: 'play' });
    await a.next(state('play'));
    anon.send({ type: 'buffering', waiting: true });
    await sleep(50);
    expect(a.log.filter(state('wait'))).toHaveLength(0);
    a.close();
    b.close();
    anon.close();
  });
});

describe('прогресс с другого устройства', () => {
  const ep = (i: number) => release.episodes[i]!.id;
  /** простое хранилище в памяти — как файл, только без диска */
  const memoryStore = () => {
    let rooms: SavedRoom[] = [];
    return { load: () => rooms, save: (r: SavedRoom[]) => void (rooms = r) };
  };

  it('удалённая комната продолжается с того, где смотрели последними; старый restore её не откатывает', async () => {
    const { url } = await start(okCatalog, { rooms: { emptyTtlMs: 50 } });
    // устройство B: смотрело до 5-й серии, 10:00
    const b = await connect(url('zzzzzz'));
    await b.next(state('join'));
    b.send({ type: 'hello', name: 'Вика' });
    b.send({ type: 'episode', episodeId: ep(4) });
    await b.next(state('episode'));
    b.send({ type: 'seek', position: 600 });
    await b.next(state('seek'));
    b.close();
    await sleep(150); // комната пустая — удалилась, состояние запомнено
    // устройство A: открыло ту же комнату со старым прогрессом (3-я серия, 1:00) из своего браузера
    const a = await connect(url('zzzzzz'));
    expect(sessionOf(await a.next(state('join')))).toMatchObject({ episodeId: ep(4), position: 600 });
    a.send({ type: 'restore', alias: 'tokyo-revengers', episodeId: ep(2), position: 60, rate: 1, at: 1 });
    await sleep(100);
    expect(a.log.filter(state('restore'))).toHaveLength(0);
    a.close();
  });

  it('restore новее сохранённого на сервере — применяется', async () => {
    const { url } = await start(okCatalog, { rooms: { emptyTtlMs: 50 } });
    const b = await connect(url('zzzzzz'));
    await b.next(state('join'));
    b.send({ type: 'release', input: 'tokyo-revengers' });
    await b.next(state('release'));
    b.close();
    await sleep(150);
    const a = await connect(url('zzzzzz'));
    await a.next(state('join'));
    a.send({
      type: 'restore',
      alias: 'tokyo-revengers',
      episodeId: ep(6),
      position: 30,
      rate: 1,
      at: Date.now(),
    });
    expect(sessionOf(await a.next(state('restore')))).toMatchObject({ episodeId: ep(6), position: 30 });
    a.close();
  });

  it('без сохранённого: из нескольких restore побеждает самый свежий, а не первый', async () => {
    const { url } = await start(okCatalog);
    const a = await connect(url('zzzzzz'));
    await a.next(state('join'));
    a.send({ type: 'restore', alias: 'tokyo-revengers', episodeId: ep(2), position: 60, rate: 1, at: 1000 });
    await a.next(state('restore'));
    const b = await connect(url('zzzzzz'));
    b.send({ type: 'restore', alias: 'tokyo-revengers', episodeId: ep(4), position: 600, rate: 1, at: 2000 });
    expect(sessionOf(await a.next(state('restore')))).toMatchObject({ episodeId: ep(4), position: 600 });
    a.send({ type: 'restore', alias: 'tokyo-revengers', episodeId: ep(2), position: 60, rate: 1, at: 1500 });
    await sleep(100);
    expect(b.log.filter(state('restore'))).toHaveLength(1);
    a.close();
    b.close();
  });

  it('зашёл со старым прогрессом и вышел — сохранённое не становится «свежее» более нового', async () => {
    const { url, app } = await start(okCatalog, { rooms: { emptyTtlMs: 50 } });
    const old = Date.now() - 3600_000;
    const a = await connect(url('zzzzzz'));
    await a.next(state('join'));
    a.send({ type: 'restore', alias: 'tokyo-revengers', episodeId: ep(2), position: 60, rate: 1, at: old });
    await a.next(state('restore'));
    a.close();
    await sleep(150);
    expect(app.rooms.progress('zzzzzz')).toMatchObject({ at: old, session: { position: 60 } });
  });

  it('состояния комнат переживают перезапуск сервера (store)', async () => {
    const store = memoryStore();
    const first = await start(okCatalog, { rooms: { store } });
    const a = await connect(first.url('zzzzzz'));
    await a.next(state('join'));
    a.send({ type: 'episode', episodeId: ep(7) });
    await a.next(state('episode'));
    a.send({ type: 'seek', position: 123 });
    await a.next(state('seek'));
    a.close();
    await first.app.close();
    expect(store.load().map((r) => r.code)).toEqual(['zzzzzz']);
    const second = await start(okCatalog, { rooms: { store } });
    const b = await connect(second.url('zzzzzz'));
    expect(sessionOf(await b.next(state('join')))).toMatchObject({
      episodeId: ep(7),
      position: 123,
      paused: true,
    });
    b.close();
  });

  it('/api/rooms/progress: серия, время и тайтл — для плиток на главной', async () => {
    const { url, http } = await start(okCatalog);
    const a = await connect(url('zzzzzz'));
    await a.next(state('join'));
    a.send({ type: 'seek', position: 42 });
    await a.next(state('seek'));
    const res = (await (await fetch(`${http}/api/rooms/progress?code=zzzzzz&code=abcdef`)).json()) as Record<
      string,
      unknown
    >;
    expect(Object.keys(res)).toEqual(['zzzzzz']);
    expect(res.zzzzzz).toMatchObject({
      alias: 'tokyo-revengers',
      ordinal: 1,
      position: 42,
      title: 'Токийские мстители',
    });
    a.close();
  });
});
