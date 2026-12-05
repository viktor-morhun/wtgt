import { describe, expect, it } from 'vitest';
import { isPrivateAddress, probeDirect } from '../src/catalog/direct';

/** Подставной «интернет»: адрес → ответ; хосты резолвятся в публичный адрес, кроме *.internal. */
function net(routes: Record<string, () => Response>) {
  const fetch = (async (input: URL | string) => {
    const route = routes[String(input)];
    if (!route) return new Response('not found', { status: 404 });
    return route();
  }) as typeof globalThis.fetch;
  const resolve = async (host: string) => (host.endsWith('.internal') ? ['10.0.0.5'] : ['93.184.216.34']);
  return { fetch, resolve };
}

describe('видео по прямой ссылке', () => {
  it('файл .mp4 по content-type: одна «серия» с потоком file, название — из имени файла', async () => {
    const link = 'https://cdn.example.com/shows/Doctor_Who.S05E10.mp4?t=1';
    const r = await probeDirect(
      link,
      net({ [link]: () => new Response('xx', { status: 206, headers: { 'content-type': 'video/mp4' } }) }),
    );
    expect(r).toMatchObject({
      alias: `url:${link}`,
      title: 'Doctor Who S05E10',
      episodes: [{ id: '1', stream: { url: link, kind: 'file' } }],
    });
  });

  it('плейлист HLS узнаётся по #EXTM3U, даже если content-type невнятный', async () => {
    const link = 'https://cdn.example.com/hls/master';
    const r = await probeDirect(
      link,
      net({
        [link]: () =>
          new Response('#EXTM3U\n#EXT-X-VERSION:3', { headers: { 'content-type': 'text/plain' } }),
      }),
    );
    expect(r.episodes[0]!.stream).toEqual({ url: link, kind: 'hls' });
    expect(r.title).toBe('Видео с cdn.example.com');
  });

  it('страница сайта вместо видео — понятная ошибка', async () => {
    const link = 'https://site.example.com/serialy/34640-show.html';
    await expect(
      probeDirect(
        link,
        net({
          [link]: () => new Response('<html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
        }),
      ),
    ).rejects.toThrow('Это страница сайта, а не видео');
  });

  it('внутренние адреса — нельзя: и сразу, и через редирект', async () => {
    await expect(probeDirect('https://127.0.0.1/a.mp4', net({}))).rejects.toThrow('Эта ссылка недоступна');
    await expect(probeDirect('https://db.internal/a.mp4', net({}))).rejects.toThrow('Эта ссылка недоступна');
    const link = 'https://cdn.example.com/go.mp4';
    await expect(
      probeDirect(
        link,
        net({
          [link]: () =>
            new Response(null, { status: 302, headers: { location: 'https://db.internal/x.mp4' } }),
        }),
      ),
    ).rejects.toThrow('Эта ссылка недоступна');
  });

  it('редирект на публичный адрес проходится; в плеер — исходная ссылка', async () => {
    const link = 'https://short.example.com/v';
    const target = 'https://cdn.example.com/v.mp4';
    const r = await probeDirect(
      link,
      net({
        [link]: () => new Response(null, { status: 302, headers: { location: target } }),
        [target]: () => new Response('', { headers: { 'content-type': 'video/mp4' } }),
      }),
    );
    expect(r.episodes[0]!.stream).toEqual({ url: link, kind: 'file' });
  });

  it('isPrivateAddress', () => {
    for (const ip of [
      '10.1.2.3',
      '127.0.0.1',
      '192.168.1.1',
      '172.20.0.1',
      '169.254.169.254',
      '::1',
      'fd00::1',
      '::ffff:10.0.0.1',
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111'])
      expect(isPrivateAddress(ip), ip).toBe(false);
  });
});
