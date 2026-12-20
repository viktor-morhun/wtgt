import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createCatalog } from '../src/catalog/anilibria';
import { kodikSrc, normalizeKodik, parseYatvPage } from '../src/catalog/yummytv';

const read = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const page = read('yatv-page.html');
const serial = read('yatv-kodik-serial.html');
const movie = read('yatv-kodik-movie.html');

const SERIAL_SRC = 'https://kodikplayer.com/serial/78386/85f4d18a111da5e4e609c1d67d6a8e9c/720p';
const head = { alias: 'yatv:8522', title: 'Монолог фармацевта 3 сезон', poster: null };

describe('yummyanime.tv: страница тайтла', () => {
  it('название, постер и слоты плееров — Kodik первым', () => {
    const p = parseYatvPage(page);
    expect(p.title).toBe('Монолог фармацевта 3 сезон');
    expect(p.poster).toMatch(/^https:\/\/yummyanime\.tv\/static\/posters\/.+\.webp$/);
    expect(p.slots).toEqual([
      { slot: 1, title: 'Плеер Kodik' },
      { slot: 0, title: 'Плеер Alloha' },
    ]);
  });

  it('из ответа controller.php берём только Kodik', () => {
    expect(kodikSrc({ status: true, data: { name: 'Kodik', src: SERIAL_SRC } })?.href).toBe(SERIAL_SRC);
    expect(kodikSrc({ status: true, data: { src: 'https://absciss.thealloha.club/?token=1' } })).toBeNull();
    expect(kodikSrc({ status: true, data: { src: 'http://kodikplayer.com/serial/1/a/720p' } })).toBeNull();
    expect(kodikSrc('<html>')).toBeNull();
  });
});

describe('yummyanime.tv: озвучки из плеера Kodik', () => {
  it('сериал: 12 серий 3-го сезона, у каждой — все озвучки, выбранная на сайте первой', () => {
    const r = normalizeKodik(serial, new URL(SERIAL_SRC), head);
    expect(r.episodes.map((e) => e.id)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
      '10',
      '11',
      '12',
    ]);
    const [first] = r.episodes;
    const names = first!.dubs!.map((d) => d.name);
    expect(names[0]).toBe('AniDUB');
    expect(names).toContain('AniLibria.TV');
    expect(names).toContain('Crunchyroll.Subtitles');
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBe(12);
    expect(first!.dubs!.find((d) => d.name === 'AniMaunt')!.url).toBe(
      'https://kodikplayer.com/serial/78397/1e2be7fc5a2667548eff420aa3a467c5/720p?season=3&episode=1&only_season=true&only_episode=true&translations=false',
    );
    expect(r.episodes[11]!.dubs![0]!.url).toContain('&episode=12&');
  });

  it('озвучка, где серий меньше, в последних сериях не предлагается', () => {
    const html = serial.replace(/(data-title="AniMaunt"\s+data-episode-count=")12"/, '$110"');
    const r = normalizeKodik(html, new URL(SERIAL_SRC), head);
    expect(r.episodes[9]!.dubs!.map((d) => d.name)).toContain('AniMaunt');
    expect(r.episodes[10]!.dubs!.map((d) => d.name)).not.toContain('AniMaunt');
  });

  it('фильм: одна «серия», озвучки — ссылки на video/…', () => {
    const src = new URL('https://kodikplayer.com/video/103120/d4911ef86213e14a653587e2906c8f5c/720p');
    const r = normalizeKodik(movie, src, { ...head, alias: 'yatv:86' });
    expect(r.episodes).toHaveLength(1);
    const dubs = r.episodes[0]!.dubs!;
    expect(dubs.length).toBeGreaterThan(5);
    for (const d of dubs)
      expect(d.url).toMatch(/^https:\/\/kodikplayer\.com\/video\/\d+\/[0-9a-f]+\/720p\?translations=false$/);
  });

  it('без списка озвучек — одна, из ссылки сайта', () => {
    const html =
      '<script>var translationTitle = "AniDUB";</script><div class="serial-series-box"><select><option value="1"><option value="2"></select>';
    const r = normalizeKodik(html, new URL(SERIAL_SRC), head);
    expect(r.episodes.map((e) => e.dubs)).toEqual(
      [1, 2].map((n) => [
        {
          name: 'AniDUB',
          url: `https://kodikplayer.com/serial/78386/85f4d18a111da5e4e609c1d67d6a8e9c/720p?season=1&episode=${n}&only_season=true&only_episode=true&translations=false`,
        },
      ]),
    );
  });
});

describe('каталог: yummyanime.tv', () => {
  function site({ found = true } = {}) {
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url === 'https://yummyanime.tv/index.php?newsid=8522') {
        return found ? new Response(page) : new Response('<html>404</html>', { status: 404 });
      }
      if (url.startsWith('https://yummyanime.tv/engine/ajax/controller.php?mod=player&id=8522&slot=')) {
        if (!headers.referer) return new Response('<html>404</html>', { status: 200 });
        const slot = url.at(-1);
        const src = slot === '1' ? SERIAL_SRC : 'https://absciss.thealloha.club/?token=1';
        return Response.json({ status: true, data: { name: slot === '1' ? 'Kodik' : 'Alloha', src } });
      }
      if (url === `${SERIAL_SRC}?translations=true`) return new Response(serial);
      return new Response('nope', { status: 404 });
    });
  }

  it('«yatv:<номер>»: страница → Kodik из controller.php (с Referer) → озвучки', async () => {
    const fetch = site();
    const r = await createCatalog({ fetch: fetch as typeof globalThis.fetch }).get('yatv:8522');
    expect(r).toMatchObject({ alias: 'yatv:8522', title: 'Монолог фармацевта 3 сезон' });
    expect(r.episodes).toHaveLength(12);
    expect(r.episodes[0]!.dubs![0]!.name).toBe('AniDUB');
    // Kodik — первый же опрошенный слот, Alloha не спрашиваем
    expect(fetch.mock.calls.map(([u]) => String(u))).toEqual([
      'https://yummyanime.tv/index.php?newsid=8522',
      'https://yummyanime.tv/engine/ajax/controller.php?mod=player&id=8522&slot=1',
      `${SERIAL_SRC}?translations=true`,
    ]);
  });

  it('нет такого тайтла → not_found', async () => {
    const c = createCatalog({ fetch: site({ found: false }) as typeof globalThis.fetch });
    await expect(c.get('yatv:8522')).rejects.toMatchObject({ code: 'not_found' });
  });
});
