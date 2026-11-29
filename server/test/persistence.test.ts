import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Me, MyRoom, MyTitle } from '@wtgt/shared';
import { cleanup } from '../src/db/maintenance';
import { testDatabase } from './db';
import { connect, release, sessionOf, sleep, start, state, useTestServer } from './helpers';

useTestServer();

const ep = (i: number) => release.episodes[i]!.id;

describe('комнаты в базе', () => {
  it('состояние и чат переживают перезапуск сервера', async () => {
    const first = await start();
    const code = await first.room();
    const a = await connect(first.url(code));
    a.send({ type: 'hello', name: 'Вика' });
    a.send({ type: 'episode', episodeId: ep(7) });
    await a.next(state('episode'));
    a.send({ type: 'seek', position: 123 });
    await a.next(state('seek'));
    a.send({ type: 'chat', text: 'привет' });
    await a.next((m) => m.type === 'chat' && !m.history);
    a.close();
    await first.app.close();

    const second = await start();
    const b = await connect(second.url(code));
    expect(sessionOf(await b.next(state('join')))).toMatchObject({
      episodeId: ep(7),
      position: 123,
      paused: true,
    });
    expect(await b.next((m) => m.type === 'chat')).toMatchObject({
      history: true,
      messages: [{ from: 'Вика', text: 'привет' }],
    });
    b.close();
  });

  it('пустая комната выгружается из памяти и продолжается из базы', async () => {
    const { url, app, room } = await start(undefined, { rooms: { emptyTtlMs: 50 } });
    const code = await room();
    const a = await connect(url(code));
    a.send({ type: 'seek', position: 77 });
    await a.next(state('seek'));
    a.close();
    await sleep(150);
    expect(app.rooms.has(code)).toBe(false);
    const b = await connect(url(code));
    expect(sessionOf(await b.next(state('join'))).position).toBe(77);
    b.close();
  });
});

describe('история зрителя — на сервере', () => {
  it('сервер сам пишет прогресс тех, кто смотрит, и комнату в их «Комнаты»', async () => {
    const { url, room, device, api } = await start();
    const code = await room();
    const vika = await device();
    const a = await connect(url(code), vika.cookie);
    a.send({ type: 'hello', name: 'Вика' });
    a.send({ type: 'episode', episodeId: ep(2) });
    await a.next(state('episode'));
    a.send({ type: 'seek', position: 1300 });
    await a.next(state('seek'));
    a.close();
    await sleep(100);

    const { body: titles } = await api<MyTitle[]>(vika.cookie, '/api/me/history');
    expect(titles).toMatchObject([
      {
        alias: 'tokyo-revengers',
        title: 'Токийские мстители',
        ordinal: 3,
        position: 1300,
        watched: 1,
        fresh: 0,
      },
    ]);
    const { body: seen } = await api<Record<string, number>>(
      vika.cookie,
      '/api/me/history/tokyo-revengers/seen',
    );
    expect(seen[ep(2)]).toBeGreaterThan(0.9);
    const { body: rooms } = await api<MyRoom[]>(vika.cookie, '/api/me/rooms');
    expect(rooms).toMatchObject([{ code, title: 'Токийские мстители', ordinal: 3, position: 1300 }]);
    expect((await api<Me>(vika.cookie, '/api/me')).body.name).toBe('Вика');
  });

  it('смотрели в комнате дальше с другого устройства — старое видит актуальный прогресс комнаты', async () => {
    const { url, room, device, api } = await start(undefined, { rooms: { emptyTtlMs: 50 } });
    const code = await room();
    const phone = await device();
    const laptop = await device();
    // телефон: 1-я серия, 1:40
    const a = await connect(url(code), phone.cookie);
    a.send({ type: 'hello', name: 'Вика' });
    a.send({ type: 'seek', position: 100 });
    await a.next(state('seek'));
    a.close();
    await sleep(150);
    // ноутбук (другой зритель) в той же комнате: 5-я серия, 10:00
    const b = await connect(url(code), laptop.cookie);
    b.send({ type: 'hello', name: 'Витя' });
    b.send({ type: 'episode', episodeId: ep(4) });
    await b.next(state('episode'));
    b.send({ type: 'seek', position: 600 });
    await b.next(state('seek'));
    b.close();
    await sleep(150);
    // телефон снова: плитка и сама комната — с того, где остановились в комнате
    const { body: rooms } = await api<MyRoom[]>(phone.cookie, '/api/me/rooms');
    expect(rooms[0]).toMatchObject({ code, ordinal: 5, position: 600 });
    const again = await connect(url(code), phone.cookie);
    expect(sessionOf(await again.next(state('join')))).toMatchObject({ episodeId: ep(4), position: 600 });
    again.close();
  });

  it('убрать комнату и тайтл из своих списков', async () => {
    const { url, room, device, api } = await start();
    const code = await room();
    const v = await device();
    const a = await connect(url(code), v.cookie);
    a.send({ type: 'hello', name: 'Вика' });
    a.send({ type: 'seek', position: 10 });
    await a.next(state('seek'));
    a.close();
    await sleep(100);
    expect((await api(v.cookie, `/api/me/rooms/${code}`, { method: 'DELETE' })).status).toBe(204);
    expect((await api(v.cookie, '/api/me/history/tokyo-revengers', { method: 'DELETE' })).status).toBe(204);
    expect((await api<MyRoom[]>(v.cookie, '/api/me/rooms')).body).toEqual([]);
    expect((await api<MyTitle[]>(v.cookie, '/api/me/history')).body).toEqual([]);
  });

  it('ник: PATCH /api/me; пустой — 400', async () => {
    const { device, api } = await start();
    const v = await device();
    const ok = await api<Me>(v.cookie, '/api/me', {
      method: 'PATCH',
      body: JSON.stringify({ name: '  Вика ' }),
    });
    expect(ok.body).toMatchObject({ id: v.id, name: 'Вика' });
    const bad = await api(v.cookie, '/api/me', { method: 'PATCH', body: JSON.stringify({ name: '   ' }) });
    expect(bad.status).toBe(400);
  });

  it('без куки /api/me создаёт зрителя и ставит httpOnly-куку; та же кука — тот же зритель', async () => {
    const { http, api } = await start();
    const res = await fetch(`${http}/api/me`);
    expect(res.headers.get('set-cookie')).toMatch(
      /wtgt_sid=.+; Max-Age=\d+; Path=\/; HttpOnly; SameSite=Lax/,
    );
    const me = (await res.json()) as Me;
    const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
    expect((await api<Me>(cookie, '/api/me')).body.id).toBe(me.id);
    // в базе — только хэш токена
    const { rows } = await testDatabase().db.execute(sql`select token_hash from sessions`);
    expect(rows).toHaveLength(1);
    expect(cookie).not.toContain(String((rows[0] as { token_hash: string }).token_hash));
  });
});

describe('связать устройства', () => {
  async function watched(
    s: Awaited<ReturnType<typeof start>>,
    cookie: string,
    episode: number,
    position: number,
  ) {
    const code = await s.room();
    const c = await connect(s.url(code), cookie);
    c.send({ type: 'hello', name: 'Вика' });
    c.send({ type: 'episode', episodeId: ep(episode) });
    await c.next(state('episode'));
    c.send({ type: 'seek', position });
    await c.next(state('seek'));
    c.close();
    await sleep(100);
    return code;
  }

  it('код с одного устройства на другом: один зритель, комнаты вместе, из двух записей тайтла — свежая', async () => {
    const s = await start();
    const phone = await s.device();
    const laptop = await s.device();
    const phoneRoom = await watched(s, phone.cookie, 2, 300);
    const laptopRoom = await watched(s, laptop.cookie, 6, 900); // позже — свежее
    const { body: link } = await s.api<{ code: string; expiresAt: string }>(phone.cookie, '/api/me/link', {
      method: 'POST',
    });
    expect(link.code).toMatch(/^[a-z2-9]{6}$/);
    const redeem = await s.api<Me>(laptop.cookie, '/api/me/link/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: link.code.toUpperCase() }),
    });
    expect(redeem.body.id).toBe(phone.id);
    // ноутбук теперь тот же зритель, что и телефон
    expect((await s.api<Me>(laptop.cookie, '/api/me')).body.id).toBe(phone.id);
    const rooms = (await s.api<MyRoom[]>(phone.cookie, '/api/me/rooms')).body.map((r) => r.code).sort();
    expect(rooms).toEqual([phoneRoom, laptopRoom].sort());
    expect((await s.api<MyTitle[]>(phone.cookie, '/api/me/history')).body).toMatchObject([
      { alias: 'tokyo-revengers', ordinal: 7, position: 900 },
    ]);
    const seen = (await s.api<Record<string, number>>(laptop.cookie, '/api/me/history/tokyo-revengers/seen'))
      .body;
    expect(Object.keys(seen).sort()).toEqual([ep(2), ep(6)].sort());
  });

  it('неизвестный и просроченный код — 404', async () => {
    const s = await start();
    const v = await s.device();
    const other = await s.device();
    const bad = await s.api(v.cookie, '/api/me/link/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: 'zzzzzz' }),
    });
    expect(bad.status).toBe(404);
    const { body: link } = await s.api<{ code: string }>(other.cookie, '/api/me/link', { method: 'POST' });
    await testDatabase().db.execute(sql`update link_codes set expires_at = now() - interval '1 second'`);
    const late = await s.api(v.cookie, '/api/me/link/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: link.code }),
    });
    expect(late.status).toBe(404);
  });
});

describe('перенос старых данных из браузера', () => {
  it('комнаты и история из localStorage становятся серверными; битые записи пропускаются', async () => {
    const { device, api } = await start();
    const v = await device();
    const now = Date.now();
    const res = await api<{ imported: number }>(v.cookie, '/api/me/import', {
      method: 'POST',
      body: JSON.stringify({
        rooms: [
          {
            code: 'abcdef',
            alias: 'tokyo-revengers',
            episodeId: ep(3),
            ordinal: 4,
            position: 500,
            duration: 1420,
            rate: 1,
            dub: null,
            at: now,
          },
          { code: 'NOPE', alias: 'x' },
        ],
        history: [
          {
            alias: 'tokyo-revengers',
            title: 'Токийские мстители',
            poster: null,
            episodeId: ep(3),
            ordinal: 4,
            position: 500,
            duration: 1420,
            dub: null,
            at: now,
            count: 24,
            seen: { [ep(2)]: 1, [ep(3)]: 0.35 },
          },
          { alias: 'broken' },
        ],
      }),
    });
    expect(res.body.imported).toBe(2);
    expect((await api<MyRoom[]>(v.cookie, '/api/me/rooms')).body).toMatchObject([
      { code: 'abcdef', ordinal: 4, position: 500 },
    ]);
    expect((await api<MyTitle[]>(v.cookie, '/api/me/history')).body).toMatchObject([
      { alias: 'tokyo-revengers', ordinal: 4, position: 500, watched: 1 },
    ]);
  });
});

describe('уборка и защита', () => {
  it('cleanup: просроченные коды, забытые комнаты и зрители без устройств удаляются', async () => {
    const { db } = testDatabase();
    const { room, device, api } = await start();
    const fresh = await room();
    const old = await room();
    const v = await device();
    await api(v.cookie, '/api/me/link', { method: 'POST' });
    await db.execute(sql`update link_codes set expires_at = now() - interval '1 minute'`);
    await db.execute(sql`update rooms set active_at = now() - interval '200 days' where code = ${old}`);
    await db.execute(sql`insert into viewers (created_at) values (now() - interval '2 days')`);
    await cleanup(db);
    const codes = (await db.execute(sql`select code from rooms`)).rows.map(
      (r) => (r as { code: string }).code,
    );
    expect(codes).toEqual([fresh]);
    expect((await db.execute(sql`select * from link_codes`)).rows).toHaveLength(0);
    // старый зритель без устройств удалён, зрители с сессиями — на месте
    expect(
      (await db.execute(sql`select id from viewers where created_at < now() - interval '1 day'`)).rows,
    ).toEqual([]);
    expect((await db.execute(sql`select id from viewers where id = ${v.id}`)).rows).toHaveLength(1);
  });

  it('перебор кодов связи: больше 10 попыток в минуту — 429', async () => {
    const { device, api } = await start();
    const v = await device();
    const tries = await Promise.all(
      Array.from({ length: 12 }, () =>
        api(v.cookie, '/api/me/link/redeem', { method: 'POST', body: JSON.stringify({ code: 'zzzzzz' }) }),
      ),
    );
    expect(tries.map((t) => t.status).filter((s) => s === 429)).toHaveLength(2);
  });
});
