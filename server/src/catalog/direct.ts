import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { DIRECT_PREFIX, type Release } from '@wtgt/shared';
import { CatalogError } from './errors';

/** Столько редиректов проходим, проверяя адрес каждого. */
const MAX_REDIRECTS = 3;
/** Первые байты ответа — достаточно, чтобы узнать плейлист HLS. */
const SNIFF_BYTES = 1024;

const FILE_EXT = /\.(mp4|m4v|webm|mov|ogv)$/i;
const HLS_EXT = /\.m3u8$/i;

export type Resolve = (host: string) => Promise<string[]>;

const resolveHost: Resolve = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/** Адрес внутренней сети, самого сервера или служебный — туда по ссылкам зрителей не ходим (SSRF). */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (isIP(v4) === 4) {
    const [a, b] = v4.split('.').map(Number) as [number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  const v6 = ip.toLowerCase();
  return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || /^ff/.test(v6);
}

async function assertPublic(url: URL, resolve: Resolve): Promise<void> {
  if (url.protocol !== 'https:') throw new CatalogError('not_found', 'Нужна ссылка https');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => []);
  if (!addresses.length) throw new CatalogError('not_found', 'Сайт с видео не найден');
  if (addresses.some(isPrivateAddress)) throw new CatalogError('not_found', 'Эта ссылка недоступна');
}

/** Название из ссылки: имя файла без расширения, иначе — сайт. */
function titleOf(url: URL): string {
  const file = decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) ?? '')
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[._]+/g, ' ')
    .trim();
  const generic = !file || /^(index|master|playlist|video|stream|manifest)$/i.test(file);
  return generic ? `Видео с ${url.hostname}` : file.slice(0, 120);
}

/**
 * Видео по прямой ссылке → релиз из одной «серии» с потоком. Проверяем, что по ссылке действительно
 * видеофайл или плейлист HLS: страница сайта (text/html) — ошибка с подсказкой, что нужна прямая ссылка.
 */
export async function probeDirect(
  link: string,
  { fetch: doFetch = fetch, resolve = resolveHost, timeoutMs = 10_000 } = {},
): Promise<Release> {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new CatalogError('not_found', 'Это не ссылка');
  }
  let res: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublic(url, resolve);
    try {
      res = await doFetch(url, {
        redirect: 'manual',
        headers: { range: `bytes=0-${SNIFF_BYTES - 1}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new CatalogError('unavailable', 'Сайт с видео не отвечает');
    }
    const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!next) break;
    url = new URL(next, url);
    res = null;
  }
  if (!res) throw new CatalogError('not_found', 'Слишком много перенаправлений');
  if (!res.ok) throw new CatalogError('not_found', `Видео по ссылке не открылось (${res.status})`);

  const type = (res.headers.get('content-type') ?? '').toLowerCase();
  const head = type.startsWith('video/') ? '' : (await res.text().catch(() => '')).slice(0, SNIFF_BYTES);
  void res.body?.cancel().catch(() => {});
  let kind: 'file' | 'hls';
  if (type.includes('mpegurl') || head.trimStart().startsWith('#EXTM3U') || HLS_EXT.test(url.pathname)) {
    kind = 'hls';
  } else if (type.startsWith('video/') || FILE_EXT.test(url.pathname)) {
    kind = 'file';
  } else if (type.includes('text/html')) {
    throw new CatalogError(
      'not_found',
      'Это страница сайта, а не видео — нужна прямая ссылка на .mp4 или .m3u8',
    );
  } else {
    throw new CatalogError('not_found', 'По ссылке не видео — нужна прямая ссылка на .mp4 или .m3u8');
  }

  return {
    alias: DIRECT_PREFIX + link,
    title: titleOf(url),
    poster: null,
    // в плеер — исходная ссылка: адрес после редиректов у CDN бывает одноразовым
    episodes: [
      { id: '1', ordinal: 1, name: url.hostname, duration: 0, hls: {}, stream: { url: link, kind } },
    ],
  };
}
