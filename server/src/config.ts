import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** Настройки сервера из переменных окружения: проверяются при старте, ошибка — сразу и понятно. */
const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  /** postgres://user:pass@host:5432/db */
  DATABASE_URL: z
    .string({ required_error: 'DATABASE_URL не задан — нужна база PostgreSQL' })
    .url('DATABASE_URL — это адрес вида postgres://user:pass@host:5432/db'),
  /** тайтл новой комнаты; пусто — комната начинается без тайтла */
  DEFAULT_RELEASE: z
    .string()
    .optional()
    .transform((s) => s?.trim() || null),
  WEB_DIST: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  NODE_ENV: z.string().default('development'),
});

export type Config = {
  port: number;
  databaseUrl: string;
  defaultRelease: string | null;
  webDist: string;
  logLevel: z.infer<typeof envSchema>['LOG_LEVEL'];
  /** куки только по HTTPS (за Traefik в проде) */
  secureCookies: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const r = envSchema.safeParse(env);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Неверные настройки окружения:\n${lines}`);
  }
  const e = r.data;
  return {
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    defaultRelease: e.DEFAULT_RELEASE,
    webDist: e.WEB_DIST ?? fileURLToPath(new URL('../../web/dist', import.meta.url)),
    logLevel: e.LOG_LEVEL,
    secureCookies: e.NODE_ENV === 'production',
  };
}
