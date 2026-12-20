const ALIAS = /^[a-z0-9][a-z0-9-]{0,99}$/;

/** Релизы YummyAnime отличаются от алиасов AniLibria приставкой. */
export const YUMMY_PREFIX = 'yummy:';

export const isYummy = (alias: string): boolean => alias.startsWith(YUMMY_PREFIX);

/** Тайтлы yummyanime.tv (другой сайт, не yummyani.me): «yatv:<номер новости>». */
export const YATV_PREFIX = 'yatv:';
const YATV_ID = /^[1-9][0-9]{0,8}$/;

export const isYummyTv = (alias: string): boolean => alias.startsWith(YATV_PREFIX);

/** Видео по прямой ссылке (.mp4, .m3u8): «url:https://…». */
export const DIRECT_PREFIX = 'url:';
/** Длина ссылки на видео — с запасом на подписанные ссылки CDN. */
export const DIRECT_URL_MAX = 2000;

export const isDirect = (alias: string): boolean => alias.startsWith(DIRECT_PREFIX);

/** Ссылка для «url:…»: только https (страница сайта — по https, видео по http браузер не пустит). */
function directAlias(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  url.hash = '';
  return url.href.length <= DIRECT_URL_MAX ? DIRECT_PREFIX + url.href : null;
}

/**
 * Алиас релиза из ссылки или голого алиаса:
 * AniLibria — anilibria.tv/release/<a>.html, aniliberty.top/anime/releases/release/<a>[/episodes], anilibria.top/…;
 * YummyAnime — yummyani.me/catalog/item/<a> (и old./ru.) → «yummy:<a>»;
 * YummyAnime.TV — yummyanime.tv/<номер>-<название>.html → «yatv:<номер>»;
 * любая другая https-ссылка — видео по прямой ссылке → «url:<ссылка>» (что это видео, проверяет сервер).
 */
export function parseAlias(input: string): string | null {
  const raw = input.trim();
  if (isDirect(raw)) return directAlias(raw.slice(DIRECT_PREFIX.length));
  const text = raw.toLowerCase();
  if (ALIAS.test(text)) return text;
  if (isYummy(text)) return ALIAS.test(text.slice(YUMMY_PREFIX.length)) ? text : null;
  if (isYummyTv(text)) return YATV_ID.test(text.slice(YATV_PREFIX.length)) ? text : null;

  let url: URL;
  try {
    url = new URL(/^https?:\/\//.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const parts = url.pathname.split('/').filter(Boolean);
  const after = (segment: string) => {
    const i = parts.lastIndexOf(segment);
    return i >= 0 ? parts[i + 1] : undefined;
  };

  if (/(^|\.)(yummyani|yummy-anime|yani)\.[a-z]+$/.test(url.hostname)) {
    const slug = after('item');
    return slug && ALIAS.test(slug) ? YUMMY_PREFIX + slug : null;
  }
  if (/(^|\.)yummyanime\.tv$/.test(url.hostname)) {
    const id = /^\/(\d+)-[^/]*\.html$/.exec(url.pathname)?.[1] ?? url.searchParams.get('newsid');
    return id && YATV_ID.test(id) ? YATV_PREFIX + id : null;
  }
  // не AniLibria — ссылка на видео (регистр в пути важен, поэтому из исходной строки)
  if (!/(^|\.)(anilibria|aniliberty|anilib)\.[a-z]+$/.test(url.hostname)) {
    return /^https:\/\//i.test(raw) ? directAlias(raw) : null;
  }
  const alias = after('release')?.replace(/\.html?$/, '');
  return alias && ALIAS.test(alias) ? alias : null;
}
