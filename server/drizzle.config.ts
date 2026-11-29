import { defineConfig } from 'drizzle-kit';

// Миграции: pnpm --filter @wtgt/server db:generate (после правки src/db/schema.ts)
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/wtgt' },
});
