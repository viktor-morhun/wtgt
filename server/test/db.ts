import { sql } from 'drizzle-orm';
import { connect, type Database } from '../src/db';

/** Тестовая база — настоящий PostgreSQL; схема создаётся миграциями в global-setup. */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/wtgt_test';

let shared: Database | null = null;

export function testDatabase(): Database {
  shared ??= connect(TEST_DATABASE_URL, { max: 5 });
  return shared;
}

/** Пустые таблицы перед каждым тестом. */
export async function resetDatabase(): Promise<void> {
  await testDatabase().db.execute(sql`
    truncate viewers, sessions, rooms, chat_messages, viewer_rooms, watch_progress, episode_progress, link_codes
    restart identity cascade`);
}

export async function closeTestDatabase(): Promise<void> {
  await shared?.close();
  shared = null;
}
