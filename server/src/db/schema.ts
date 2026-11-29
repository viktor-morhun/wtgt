import { sql } from 'drizzle-orm';
import {
  bigint,
  doublePrecision,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Зритель без аккаунта: появляется при первом заходе, узнаётся по куке сессии.
 * Несколько устройств — несколько сессий одного зрителя (связываются кодом).
 */
export const viewers = pgTable('viewers', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name'),
  createdAt: at('created_at').notNull().defaultNow(),
  lastSeenAt: at('last_seen_at').notNull().defaultNow(),
});

/** Сессия устройства: в куке — случайный токен, здесь — только его SHA-256. */
export const sessions = pgTable(
  'sessions',
  {
    tokenHash: text('token_hash').primaryKey(),
    viewerId: uuid('viewer_id')
      .notNull()
      .references(() => viewers.id, { onDelete: 'cascade' }),
    createdAt: at('created_at').notNull().defaultNow(),
    lastSeenAt: at('last_seen_at').notNull().defaultNow(),
  },
  (t) => [index('sessions_viewer_idx').on(t.viewerId), index('sessions_seen_idx').on(t.lastSeenAt)],
);

/**
 * Комната и её последнее состояние: что смотрят и где остановились. Живая сессия — в памяти сервера,
 * сюда пишется после каждого изменения; после перезапуска комната продолжается отсюда.
 */
export const rooms = pgTable(
  'rooms',
  {
    code: text('code').primaryKey(),
    createdAt: at('created_at').notNull().defaultNow(),
    createdBy: uuid('created_by').references(() => viewers.id, { onDelete: 'set null' }),
    /** когда в комнате последний раз кто-то был или что-то менялось */
    activeAt: at('active_at').notNull().defaultNow(),
    alias: text('alias'),
    episodeId: text('episode_id'),
    position: doublePrecision('position').notNull().default(0),
    rate: real('rate').notNull().default(1),
    dub: text('dub'),
  },
  (t) => [index('rooms_active_idx').on(t.activeAt)],
);

/** Чат комнаты: последние сообщения отдаются входящим. */
export const chatMessages = pgTable(
  'chat_messages',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    roomCode: text('room_code')
      .notNull()
      .references(() => rooms.code, { onDelete: 'cascade' }),
    viewerId: uuid('viewer_id').references(() => viewers.id, { onDelete: 'set null' }),
    author: text('author').notNull(),
    body: text('body').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [index('chat_room_idx').on(t.roomCode, t.id)],
);

/** В каких комнатах зритель был — плитки «Комнаты» на главной. */
export const viewerRooms = pgTable(
  'viewer_rooms',
  {
    viewerId: uuid('viewer_id')
      .notNull()
      .references(() => viewers.id, { onDelete: 'cascade' }),
    roomCode: text('room_code')
      .notNull()
      .references(() => rooms.code, { onDelete: 'cascade' }),
    lastVisitAt: at('last_visit_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.viewerId, t.roomCode] }),
    index('viewer_rooms_recent_idx').on(t.viewerId, t.lastVisitAt),
  ],
);

/** История просмотра по тайтлам: где зритель остановился, в какой бы комнате ни смотрел. */
export const watchProgress = pgTable(
  'watch_progress',
  {
    viewerId: uuid('viewer_id')
      .notNull()
      .references(() => viewers.id, { onDelete: 'cascade' }),
    alias: text('alias').notNull(),
    title: text('title').notNull(),
    poster: text('poster'),
    episodeId: text('episode_id').notNull(),
    ordinal: real('ordinal').notNull(),
    position: doublePrecision('position').notNull(),
    /** длительность серии, секунды; 0 — неизвестна */
    duration: doublePrecision('duration').notNull(),
    dub: text('dub'),
    /** сколько серий было у тайтла при просмотре — больше стало, значит вышли новые */
    episodesCount: integer('episodes_count'),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.viewerId, t.alias] }),
    index('watch_progress_recent_idx').on(t.viewerId, t.updatedAt),
  ],
);

/** Сколько просмотрено в каждой серии — отметки в списке серий. */
export const episodeProgress = pgTable(
  'episode_progress',
  {
    viewerId: uuid('viewer_id').notNull(),
    alias: text('alias').notNull(),
    episodeId: text('episode_id').notNull(),
    /** просмотренная доля 0..1, не уменьшается */
    fraction: real('fraction').notNull(),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.viewerId, t.alias, t.episodeId] }),
    foreignKey({
      columns: [t.viewerId, t.alias],
      foreignColumns: [watchProgress.viewerId, watchProgress.alias],
    }).onDelete('cascade'),
  ],
);

/** Код, чтобы связать ещё одно устройство с этим зрителем: 6 символов, живёт 10 минут. */
export const linkCodes = pgTable(
  'link_codes',
  {
    code: text('code').primaryKey(),
    viewerId: uuid('viewer_id')
      .notNull()
      .references(() => viewers.id, { onDelete: 'cascade' }),
    expiresAt: at('expires_at').notNull(),
  },
  (t) => [index('link_codes_expires_idx').on(t.expiresAt)],
);

export const now = sql`now()`;
