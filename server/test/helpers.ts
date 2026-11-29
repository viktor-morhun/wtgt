import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeEach } from 'vitest';
import WebSocket from 'ws';
import type { ClientMessage, ServerMessage, Session } from '@wtgt/shared';
import { CatalogError, normalizeRelease, type Catalog } from '../src/catalog/anilibria';
import { normalizeYummy } from '../src/catalog/yummy';
import { buildApp } from '../src/app';
import { closeTestDatabase, resetDatabase, testDatabase } from './db';

export const release = normalizeRelease(
  JSON.parse(readFileSync(new URL('./fixtures/tokyo-revengers.json', import.meta.url), 'utf8')),
);
export const yummy = normalizeYummy(
  JSON.parse(readFileSync(new URL('./fixtures/yummy-devochka.json', import.meta.url), 'utf8')),
);
export const okCatalog: Catalog = {
  get: async (alias) => {
    if (alias === 'tokyo-revengers') return release;
    if (alias === yummy.alias) return yummy;
    if (alias === 'other') return { ...release, alias: 'other', title: 'Другой' };
    throw new CatalogError('not_found', 'Релиз не найден');
  },
};

type App = Awaited<ReturnType<typeof buildApp>>;
let apps: App[] = [];

/** Каждому тесту — пустая база; серверы теста закрываются после него. */
export function useTestServer() {
  beforeEach(resetDatabase);
  afterEach(async () => {
    await Promise.all(apps.map((a) => a.close()));
    apps = [];
  });
  afterAll(closeTestDatabase);
}

export async function start(catalog = okCatalog, opts: Partial<Parameters<typeof buildApp>[0]> = {}) {
  const app = await buildApp({
    database: testDatabase(),
    catalog,
    defaultRelease: 'tokyo-revengers',
    cleanupEveryMs: 0,
    ...opts,
  });
  apps.push(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  const http = `http://127.0.0.1:${port}`;
  const room = async () => {
    const { code } = (await (await fetch(`${http}/api/rooms`, { method: 'POST' })).json()) as {
      code: string;
    };
    await (await app.rooms.ensure(code))!.ensureEpisode();
    return code;
  };
  /** новое «устройство»: кука сессии нового зрителя */
  const device = async () => {
    const res = await fetch(`${http}/api/me`);
    const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
    const me = (await res.json()) as { id: string };
    return { cookie, id: me.id };
  };
  /** HTTP-запрос от «устройства» */
  const api = async <T = unknown>(cookie: string, path: string, init: RequestInit = {}) => {
    const res = await fetch(`${http}${path}`, {
      ...init,
      headers: { cookie, ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
    });
    return { status: res.status, body: (res.status === 204 ? null : await res.json()) as T };
  };
  return { app, http, room, device, api, url: (code: string) => `ws://127.0.0.1:${port}/ws?room=${code}` };
}

export type Pred = (m: ServerMessage) => boolean;
export type Conn = {
  send(msg: ClientMessage): void;
  /** следующее подходящее сообщение (уже пришедшее или будущее); забирает его из лога */
  next(pred: Pred, timeoutMs?: number): Promise<ServerMessage>;
  log: ServerMessage[];
  close(): void;
};

export function connect(url: string, cookie?: string): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, cookie ? { headers: { cookie } } : undefined);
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

export const state =
  (cause?: string): Pred =>
  (m) =>
    m.type === 'state' && (!cause || m.cause === cause);
export const sessionOf = (m: ServerMessage): Session => {
  if (m.type !== 'state') throw new Error(`ожидали state, пришло ${m.type}`);
  return m.session;
};
export const names =
  (...expected: string[]): Pred =>
  (m) =>
    m.type === 'members' && m.members.map((x) => x.name).join(',') === expected.join(',');
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
