import { sql } from 'drizzle-orm';
import { connect } from '../src/db';
import { TEST_DATABASE_URL } from './db';

/** Перед тестами: тестовая база с нуля и все миграции — так же, как при деплое. */
export default async function setup() {
  const database = connect(TEST_DATABASE_URL, { max: 1 });
  try {
    await database.db.execute(sql`drop schema if exists public cascade`);
    await database.db.execute(sql`drop schema if exists drizzle cascade`);
    await database.db.execute(sql`create schema public`);
    await database.migrate();
  } finally {
    await database.close();
  }
}
