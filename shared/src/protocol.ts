import { z } from 'zod';
import { DIRECT_URL_MAX } from './alias';

export const RATES = [0.5, 1, 1.25, 1.5, 2] as const;
export type Rate = (typeof RATES)[number];

export const QUALITIES = [480, 720, 1080] as const;
export type Quality = (typeof QUALITIES)[number];

/** Озвучка серии: название и плеер Kodik, которым управляем через postMessage. */
export type Dub = { name: string; url: string };

/** Серия релиза в том виде, в каком её видит клиент (нормализованный ответ AniLibria или YummyAnime). */
export type Episode = {
  id: string;
  ordinal: number;
  name: string | null;
  /** секунды; 0 — неизвестно */
  duration: number;
  /** прямые потоки (AniLibria) */
  hls: Partial<Record<Quality, string>>;
  /** озвучки в плеере Kodik (YummyAnime); популярные первыми */
  dubs?: Dub[];
  /** видео по прямой ссылке: файл (.mp4, .webm) — в <video>, поток (.m3u8) — через hls.js */
  stream?: { url: string; kind: 'file' | 'hls' };
  /** опенинг и эндинг, секунды (AniLibria размечает не все серии) */
  skips?: Skip[];
};

export type Skip = { kind: 'opening' | 'ending'; from: number; to: number };

export const isPlayable = (e: Episode): boolean =>
  Object.keys(e.hls).length > 0 || !!e.dubs?.length || !!e.stream;

/** Озвучка серии: прежняя, если она есть и в этой серии, иначе первая; null — у серии нет озвучек. */
export function pickDub(e: Episode, preferred: string | null): string | null {
  if (!e.dubs?.length) return null;
  return e.dubs.some((d) => d.name === preferred) ? preferred : e.dubs[0]!.name;
}

export type Release = {
  alias: string;
  title: string;
  poster: string | null;
  episodes: Episode[];
};

/** Тайтл в поиске и в «новом» — без серий; alias годится для сессии. */
export type TitleCard = {
  alias: string;
  title: string;
  poster: string | null;
  year: number | null;
  /** «ТВ», «Фильм», … */
  kind: string | null;
  episodes: number | null;
  source: 'AniLibria' | 'YummyAnime' | 'YummyAnime.TV';
  /** для баннера на главной */
  description?: string;
  genres?: string[];
  /** «Сегодня выходят»: номер серии, которая выйдет */
  next?: number;
};

/** Подборка на главной: «Новое», «Онгоинги», «Лучшее»… */
export type Shelf = { key: string; title: string; cards: TitleCard[] };
export type Genre = { id: number; name: string };

/** GET /api/home: баннер, подборки и жанры — одним запросом. */
export type HomeFeed = { banner: TitleCard[]; shelves: Shelf[]; genres: Genre[] };

export const rateSchema = z.union(RATES.map((r) => z.literal(r)) as [z.ZodLiteral<Rate>, z.ZodLiteral<Rate>]);
const position = z
  .number()
  .finite()
  .min(0)
  .max(24 * 3600);

/** Общая сессия: источник правды — сервер (design D4). */
export const sessionSchema = z.object({
  /** null — тайтл в комнате ещё не выбран */
  alias: z.string().nullable(),
  /** null — тайтла нет или релиз ещё не удалось загрузить */
  episodeId: z.string().nullable(),
  paused: z.boolean(),
  /** позиция в секундах на момент anchor */
  position,
  /** Date.now() сервера в момент последнего изменения */
  anchor: z.number(),
  rate: rateSchema,
  /** озвучка — общая для комнаты; null — у релиза нет выбора озвучки */
  dub: z.string().nullable(),
  version: z.number().int(),
});
export type Session = z.infer<typeof sessionSchema>;

/** Строка 1–max символов после обрезки пробелов, без управляющих символов. */
const cleanText = (max: number) =>
  z
    .string()
    .max(max * 4)
    .transform((s) =>
      [...s]
        .filter((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127)
        .join('')
        .trim(),
    )
    .pipe(z.string().min(1).max(max));

export const NAME_MAX = 24;
export const nameSchema = cleanText(NAME_MAX);

export const CHAT_MAX = 500;
export const chatTextSchema = cleanText(CHAT_MAX);

/** Сообщение чата; fromId — id зрителя-автора (Me.id; '' — неизвестен), at — Date.now() сервера. */
export type ChatMessage = { id: number; fromId: string; from: string; text: string; at: number };

/** Код комнаты: 6 символов, строчные буквы и цифры без похожих 0/o и 1/l. */
export const ROOM_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
export const ROOM_CODE_LENGTH = 6;
export const isRoomCode = (s: string): boolean =>
  new RegExp(`^[${ROOM_ALPHABET}]{${ROOM_CODE_LENGTH}}$`).test(s);

export function newRoomCode(random: (n: number) => number = (n) => Math.floor(Math.random() * n)): string {
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) code += ROOM_ALPHABET[random(ROOM_ALPHABET.length)];
  return code;
}

export type Member = { id: string; name: string };

/** Зритель без аккаунта (GET /api/me): узнаётся по куке сессии; устройств может быть несколько. */
export type Me = { id: string; name: string | null };

/** Комната зрителя на главной (GET /api/me/rooms): где в ней остановились — с любого устройства. */
export type MyRoom = {
  code: string;
  /** null — тайтл в комнате ещё не выбран */
  alias: string | null;
  title: string | null;
  poster: string | null;
  ordinal: number | null;
  position: number;
  duration: number;
  /** ISO-время последнего захода */
  lastVisitAt: string;
};

/** Тайтл в истории зрителя (GET /api/me/history). */
export type MyTitle = {
  alias: string;
  title: string;
  poster: string | null;
  episodeId: string;
  ordinal: number;
  position: number;
  duration: number;
  dub: string | null;
  updatedAt: string;
  /** сколько серий досмотрено */
  watched: number;
  /** сколько серий вышло с прошлого просмотра */
  fresh: number;
};

/** Код, чтобы связать ещё одно устройство (POST /api/me/link). */
export type LinkCode = { code: string; expiresAt: string };

/** POST /api/rooms: комната сразу с тайтлом (и с серии и времени — продолжить из истории). */
export const createRoomSchema = z
  .object({
    alias: z
      .string()
      .min(1)
      .max(DIRECT_URL_MAX + 10),
    episodeId: z.string().min(1).max(100).optional(),
    position: position.optional(),
  })
  .partial()
  .nullish();

export const clientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), name: nameSchema }),
  z.object({ type: z.literal('play') }),
  z.object({ type: z.literal('pause'), position }),
  z.object({ type: z.literal('seek'), position }),
  z.object({ type: z.literal('rate'), rate: rateSchema }),
  z.object({ type: z.literal('episode'), episodeId: z.string().min(1).max(100) }),
  // ссылка на видео бывает длинной (подписанные ссылки CDN)
  z.object({
    type: z.literal('release'),
    input: z
      .string()
      .min(1)
      .max(DIRECT_URL_MAX + 100),
  }),
  z.object({ type: z.literal('dub'), dub: z.string().min(1).max(200) }),
  z.object({ type: z.literal('ended'), episodeId: z.string().min(1).max(100), version: z.number().int() }),
  z.object({ type: z.literal('ping'), t0: z.number() }),
  z.object({ type: z.literal('chat'), text: chatTextSchema }),
  /** у зрителя видео грузится (true) или снова готово (false): комната ждёт его до нескольких секунд */
  z.object({ type: z.literal('buffering'), waiting: z.boolean() }),
  /** устарело: прогресс комнат теперь хранит сервер; старые вкладки ещё присылают — игнорируется */
  z.object({
    type: z.literal('restore'),
    alias: z
      .string()
      .min(1)
      .max(DIRECT_URL_MAX + 10),
    episodeId: z.string().min(1).max(100),
    position,
    rate: rateSchema,
    /** озвучка (YummyAnime); нет в серии — берётся первая */
    dub: z.string().max(200).nullish(),
    /** на какой момент (часы сервера) это состояние актуально: из нескольких берём самое свежее */
    at: z.number().nonnegative().optional(),
  }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

/** Что изменило сессию — для коротких подсказок поверх видео. */
export type Cause =
  'join' | 'play' | 'pause' | 'seek' | 'rate' | 'episode' | 'release' | 'next' | 'end' | 'dub' | 'wait';

export type ErrorCode = 'not_found' | 'unavailable' | 'bad_request' | 'too_fast';

export type ServerMessage =
  /** by — ник автора изменения (null — сервер сам: старт, автопереход) */
  | { type: 'state'; session: Session; cause: Cause; by: string | null }
  /** участники комнаты, которые представились; you — id этого соединения */
  | { type: 'members'; members: Member[]; you: string }
  /** history — вся сохранённая история (при входе), иначе — новые сообщения */
  | { type: 'chat'; messages: ChatMessage[]; history: boolean }
  | { type: 'pong'; t0: number; server: number }
  | { type: 'error'; code: ErrorCode; message: string };

export function parseClientMessage(raw: string): ClientMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const r = clientMessageSchema.safeParse(data);
  return r.success ? r.data : null;
}
