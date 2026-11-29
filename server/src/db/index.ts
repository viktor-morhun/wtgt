import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from './schema';

export type Db = NodePgDatabase<typeof schema>;
/** База или транзакция — функции репозиториев работают с обеими. */
export type Tx = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

/** Миграции — server/drizzle: из сборки (dist/main.js) это ../drizzle, из исходников (src/db) — ../../drizzle. */
const MIGRATIONS = ['../drizzle', '../../drizzle']
  .map((rel) => fileURLToPath(new URL(rel, import.meta.url)))
  .find((dir) => existsSync(`${dir}/meta/_journal.json`))!;

export type Database = {
  db: Db;
  /** применить миграции (при старте сервера) */
  migrate(): Promise<void>;
  /** база отвечает — для /healthz */
  ping(): Promise<boolean>;
  close(): Promise<void>;
};

export function connect(url: string, { migrationsFolder = MIGRATIONS, max = 10 } = {}): Database {
  const pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000 });
  const db = drizzle(pool, { schema });
  return {
    db,
    migrate: () => migrate(db, { migrationsFolder }),
    async ping() {
      try {
        await pool.query('select 1');
        return true;
      } catch {
        return false;
      }
    },
    close: () => pool.end(),
  };
}

export { schema };
