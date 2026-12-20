import { z } from 'zod';
import { YATV_PREFIX, type Dub, type Episode, type Release, type TitleCard } from '@wtgt/shared';
import { CatalogError } from './errors';

/**
 * yummyanime.tv — сайт на DLE, API нет. Плеер на странице тайтла подгружается так:
 * GET /engine/ajax/controller.php?mod=player&id=<номер>&slot=<n> (с Referer сайта) → {data: {name, src}},
 * где у одного из слотов src — плеер Kodik на весь сериал в одной озвучке. Страница этого плеера
 * с ?translations=true перечисляет все озвучки (id и hash сериала у каждой своя) и серии сезона —
 * из них собираем по ссылке Kodik на каждую пару «серия × озвучка», как у yummyani.me.
 */
export const YATV_ORIGIN = 'https://yummyanime.tv';

const KODIK_HOST = /(^|\.)(kodik[a-z]*\.[a-z]+|aniqit\.com)$/;

const ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });

const attrs = (tag: string): Record<string, string> =>
  Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k!, decode(v!)]));

const meta = (html: string, property: string) =>
  new RegExp(`<meta[^>]+property="${property}"[^>]+content="([^"]*)"`, 'i').exec(html)?.[1];

/** Атрибуты <option> внутри первого <select> после <div class="<box>">. */
function options(html: string, box: string): Array<Record<string, string> & { selected?: string }> {
  const start = html.indexOf(`class="${box}`);
  if (start < 0) return [];
  const end = html.indexOf('</select>', start);
  const block = html.slice(start, end < 0 ? undefined : end);
  return [...block.matchAll(/<option\b([^>]*)>/g)].map(([, a]) => {
    const o = attrs(a!);
    return /\bselected\b/.test(a!) ? { ...o, selected: 'selected' } : o;
  });
}

export type YatvPage = {
  title: string;
  poster: string | null;
  slots: Array<{ slot: number; title: string }>;
};

/** Страница тайтла: название, постер и слоты плееров (Kodik — первым). */
export function parseYatvPage(html: string): YatvPage {
  const h1 = /<h1[^>]*>([^<]+)/.exec(html)?.[1];
  const og = meta(html, 'og:title')?.replace(/\s+смотреть на YummyAnime.*$/i, '');
  const title = decode(h1 ?? og ?? '').trim();
  const poster = meta(html, 'og:image');
  const slots = [...html.matchAll(/<div\b[^>]*data-player-slot="\d+"[^>]*>/g)].map(([tag]) => {
    const a = attrs(tag);
    return { slot: Number(a['data-player-slot']), title: a['data-player-title'] ?? '' };
  });
  slots.sort((a, b) => Number(/kodik/i.test(b.title)) - Number(/kodik/i.test(a.title)));
  return { title, poster: poster ? new URL(decode(poster), YATV_ORIGIN).href : null, slots };
}

/** Ссылка из ответа controller.php — только если это плеер Kodik (им управляем через postMessage). */
export function kodikSrc(raw: unknown): URL | null {
  const r = z.object({ data: z.object({ src: z.string() }).nullish() }).safeParse(raw);
  const src = r.success ? r.data.data?.src : null;
  if (!src) return null;
  try {
    const url = new URL(src.startsWith('//') ? `https:${src}` : src);
    return url.protocol === 'https:' && KODIK_HOST.test(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

type Translation = { name: string; type: 'serial' | 'video'; id: string; hash: string; count: number | null };

/**
 * Страница плеера Kodik (с ?translations=true) → серии и озвучки. В Kodik каждая озвучка — отдельный
 * сериал (или фильм) со своим id и hash; ссылка на серию — …/serial/<id>/<hash>/720p?season=&episode=.
 * Серии — выбранного сезона (на сайте у каждого сезона своя страница); у озвучки, где серий меньше,
 * последних серий нет. Озвучка, выбранная в плеере сайта, — первой.
 */
export function normalizeKodik(
  html: string,
  src: URL,
  page: Pick<Release, 'alias' | 'title' | 'poster'>,
): Release {
  const base = src.origin;
  const own = /^\/(serial|video)\/(\d+)\/([0-9a-f]+)\//.exec(src.pathname);

  let list: Translation[] = [];
  for (const o of [...options(html, 'serial-translations-box'), ...options(html, 'movie-translations-box')]) {
    const type =
      o['data-media-type'] === 'serial' ? 'serial' : o['data-media-type'] === 'video' ? 'video' : null;
    const id = o['data-media-id'];
    const hash = o['data-media-hash'];
    let name = (o['data-title'] ?? '').trim();
    if (!type || !id || !/^\d+$/.test(id) || !hash || !/^[0-9a-f]+$/.test(hash) || !name) continue;
    if (o['data-translation-type'] === 'subtitles' && !/sub|суб/i.test(name)) name += ' (субтитры)';
    if (list.some((t) => t.name === name)) continue;
    const count = Number.parseInt(o['data-episode-count'] ?? '', 10);
    const t: Translation = { name, type, id, hash, count: Number.isFinite(count) ? count : null };
    if (o.selected) list.unshift(t);
    else list.push(t);
  }
  // одна озвучка — Kodik не показывает список: берём ту, что в ссылке сайта
  if (!list.length && own) {
    const name = decode(/var translationTitle = "([^"]*)"/.exec(html)?.[1] ?? '').trim() || 'Kodik';
    list = [{ name, type: own[1] as Translation['type'], id: own[2]!, hash: own[3]!, count: null }];
  }

  const serials = list.filter((t) => t.type === 'serial');
  if (!serials.length) {
    const dubs: Dub[] = list.map((t) => ({
      name: t.name,
      url: `${base}/video/${t.id}/${t.hash}/720p?translations=false`,
    }));
    const episodes: Episode[] = dubs.length
      ? [{ id: '1', ordinal: 1, name: null, duration: 0, hls: {}, dubs }]
      : [];
    return { ...page, episodes };
  }

  const seasons = options(html, 'serial-seasons-box');
  const season = (seasons.find((s) => s.selected) ?? seasons[0])?.value ?? '1';
  const numbers = options(html, 'serial-series-box')
    .map((o) => Number.parseInt(o.value ?? '', 10))
    .filter((n) => Number.isFinite(n) && n > 0);
  // одна страница — один сезон: тогда число серий у озвучки — его серии, и у кого-то их может быть больше
  const single = seasons.length <= 1;
  const most = Math.max(numbers.length, ...(single ? serials.map((t) => t.count ?? 0) : []));
  while (numbers.length < most) numbers.push((numbers.at(-1) ?? 0) + 1);

  const episodes: Episode[] = numbers.map((n, i) => ({
    id: String(n),
    ordinal: n,
    name: null,
    duration: 0,
    hls: {},
    dubs: serials
      .filter((t) => !single || t.count == null || i < t.count)
      .map((t) => ({
        name: t.name,
        url: `${base}/serial/${t.id}/${t.hash}/720p?season=${encodeURIComponent(season)}&episode=${n}&only_season=true&only_episode=true&translations=false`,
      })),
  }));
  return { ...page, episodes };
}

type Options = { fetch: typeof fetch; timeoutMs: number };

/** «yatv:<номер>» → релиз: страница тайтла, ссылка на Kodik из controller.php, озвучки со страницы Kodik. */
export async function loadYummyTv(alias: string, { fetch: doFetch, timeoutMs }: Options): Promise<Release> {
  const id = alias.slice(YATV_PREFIX.length);
  const get = async (url: string, headers: Record<string, string> = {}) => {
    try {
      return await doFetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new CatalogError('unavailable', 'YummyAnime.TV не отвечает');
    }
  };

  // DLE переадресует ?newsid=<номер> на страницу тайтла
  const res = await get(`${YATV_ORIGIN}/index.php?newsid=${encodeURIComponent(id)}`, { accept: 'text/html' });
  if (res.status === 404) throw new CatalogError('not_found', 'Релиз не найден');
  if (!res.ok) throw new CatalogError('unavailable', 'YummyAnime.TV не отвечает');
  const page = parseYatvPage(await res.text());
  if (!page.title || !page.slots.length) throw new CatalogError('not_found', 'Релиз не найден');

  let src: URL | null = null;
  for (const { slot } of page.slots) {
    const r = await get(
      `${YATV_ORIGIN}/engine/ajax/controller.php?mod=player&id=${encodeURIComponent(id)}&slot=${slot}`,
      {
        accept: 'application/json',
        // без Referer сайт отвечает страницей 404
        referer: `${YATV_ORIGIN}/engine/ajax/controller.php?mod=xfp&r=3`,
      },
    );
    src = r.ok ? kodikSrc(await r.json().catch(() => null)) : null;
    if (src) break;
  }
  const release = { alias, title: page.title, poster: page.poster };
  if (!src) return { ...release, episodes: [] };

  const player = new URL(src);
  player.searchParams.set('translations', 'true');
  const k = await get(player.href, { accept: 'text/html', referer: `${YATV_ORIGIN}/` });
  if (!k.ok) throw new CatalogError('unavailable', 'Плеер Kodik не отвечает');
  return normalizeKodik(await k.text(), src, release);
}

/** Типы в выдаче сайта — к тем же словам, что у AniLibria и YummyAnime. */
const KINDS: Record<string, string> = { сериалы: 'ТВ', сериал: 'ТВ', фильмы: 'Фильм', фильм: 'Фильм' };

/**
 * Быстрый поиск сайта (POST /engine/ajax/controller.php?mod=search, query=…, с Referer) — HTML со
 * ссылками <a class="fast-search-result-item" href="/<номер>-<название>.html">: постер 40×60
 * (без «40x60/» в пути — полный), <b>название</b>, «<год>, <тип>». Ничего не нашлось — <span class="notfound">.
 */
export function yatvCards(html: string): TitleCard[] {
  const cards: TitleCard[] = [];
  for (const [, tag, body] of html.matchAll(
    /<a\b([^>]*class="[^"]*fast-search-result-item[^"]*"[^>]*)>([\s\S]*?)<\/a>/g,
  )) {
    const id = /^\/(\d+)-[^/]*\.html$/.exec(attrs(tag!).href ?? '')?.[1];
    const title = decode(/<b>([^<]+)<\/b>/.exec(body!)?.[1] ?? '').trim();
    if (!id || !title || cards.some((c) => c.alias === YATV_PREFIX + id)) continue;
    const img = /<img\b[^>]*>/.exec(body!)?.[0];
    const src = img ? attrs(img).src : undefined;
    const [year, kind] = decode(/<\/b>\s*<div>([^<]*)<\/div>/.exec(body!)?.[1] ?? '')
      .split(',')
      .map((x) => x.trim());
    const y = Number.parseInt(year ?? '', 10);
    cards.push({
      alias: YATV_PREFIX + id,
      title,
      poster: src ? new URL(src.replace(/\/\d+x\d+\//, '/'), YATV_ORIGIN).href : null,
      year: y > 1900 ? y : null,
      kind: kind ? (KINDS[kind.toLowerCase()] ?? kind) : null,
      episodes: null,
      source: 'YummyAnime.TV',
    });
  }
  return cards;
}

/** Запрос быстрого поиска: без Referer сайт отвечает страницей 404. */
export const yatvSearchRequest = (query: string): [string, RequestInit] => [
  `${YATV_ORIGIN}/engine/ajax/controller.php?mod=search`,
  {
    method: 'POST',
    headers: {
      accept: 'text/html',
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      referer: `${YATV_ORIGIN}/`,
    },
    body: new URLSearchParams({ query }).toString(),
  },
];
