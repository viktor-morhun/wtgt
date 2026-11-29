import { createCatalog } from './catalog/anilibria';
import { createFinder } from './catalog/search';
import { buildApp } from './app';
import { loadConfig } from './config';
import { connect } from './db';

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (e) {
  // без стектрейса: что не так с окружением — и всё
  console.error((e as Error).message);
  process.exit(1);
}
const database = connect(config.databaseUrl);
// схема базы — до приёма запросов: новые таблицы и поля появляются сами при деплое
await database.migrate();

const app = await buildApp({
  database,
  catalog: createCatalog(),
  finder: createFinder(),
  defaultRelease: config.defaultRelease,
  webDist: config.webDist,
  secureCookies: config.secureCookies,
  logger: { level: config.logLevel },
});

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  app.log.info({ signal }, 'shutting down');
  // комнаты сохраняются в базу в onClose, потом закрываем соединения с ней
  await app.close();
  await database.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ port: config.port, host: '0.0.0.0' });
