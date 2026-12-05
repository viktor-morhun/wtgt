import { existsSync } from 'node:fs';
import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyError, type FastifyServerOptions } from 'fastify';
import type { Catalog } from './catalog/anilibria';
import type { Finder } from './catalog/search';
import type { Database } from './db';
import { cleanup } from './db/maintenance';
import { catalogRoutes } from './http/catalog';
import { meRoutes } from './http/me';
import { roomRoutes } from './http/rooms';
import { Rooms } from './rooms/registry';

export { WS_CLOSE_NO_ROOM } from './http/rooms';

type Options = {
  database: Database;
  catalog: Catalog;
  /** поиск тайтлов и подборки; без него /api/search, /api/home и т. п. отвечают 404 */
  finder?: Finder;
  /** тайтл новой комнаты; null — комната начинается без тайтла */
  defaultRelease?: string | null;
  /** собранный web/dist; без него сервер отдаёт только API и /ws */
  webDist?: string;
  logger?: FastifyServerOptions['logger'];
  rooms?: ConstructorParameters<typeof Rooms>[4];
  /** куки только по HTTPS (прод за Traefik) */
  secureCookies?: boolean;
  /** уборка базы раз в столько; 0 — не убирать (тесты) */
  cleanupEveryMs?: number;
};

/** Запросов к API и /ws с одного адреса в минуту — сверх этого 429. */
const RATE_PER_MINUTE = 300;

/**
 * Content-Security-Policy: свой код и стили; видео и постеры — с CDN источников (https), плееры Kodik —
 * во фрейме, hls.js собирает видео из blob: — всё остальное запрещено.
 */
const csp = {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'"],
  // React ставит стили атрибутом style (прогресс, задержки анимаций)
  styleSrc: ["'self'", "'unsafe-inline'"],
  imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
  mediaSrc: ["'self'", 'blob:', 'https:'],
  connectSrc: ["'self'", 'https:', 'wss:'],
  frameSrc: ['https:'],
  workerSrc: ["'self'", 'blob:'],
  fontSrc: ["'self'", 'data:'],
  objectSrc: ["'none'"],
  baseUri: ["'self'"],
  frameAncestors: ["'self'"],
  formAction: ["'self'"],
};

export async function buildApp({
  database,
  catalog,
  finder,
  defaultRelease = null,
  webDist,
  logger = false,
  rooms: roomOpts,
  secureCookies = false,
  cleanupEveryMs = 3600_000,
}: Options) {
  // за Traefik: адрес клиента и https — из X-Forwarded-*
  // maxParamLength — алиас видео по ссылке в адресе /api/release/:alias бывает длинным
  const app = Fastify({ logger, trustProxy: true, maxParamLength: 4096 });
  const { db } = database;
  const rooms = new Rooms(db, catalog, defaultRelease, (err, msg) => app.log.error({ err }, msg), roomOpts);
  app.decorate('rooms', rooms);
  app.decorate('database', database);

  await app.register(fastifyHelmet, {
    // на HTTPS-проде — ещё и upgrade-insecure-requests; локально по http он бы всё ломал
    contentSecurityPolicy: { directives: { ...csp, upgradeInsecureRequests: secureCookies ? [] : null } },
    hsts: secureCookies,
    // постеры и плееры с чужих доменов — без COEP
    crossOriginEmbedderPolicy: false,
    // Kodik и CDN могут проверять, с какого сайта открыли
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });
  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, {
    max: RATE_PER_MINUTE,
    timeWindow: '1 minute',
    // статика — без лимита: страница и её файлы
    allowList: (req) => !req.url.startsWith('/api/') && !req.url.startsWith('/ws'),
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: 429,
      code: 'too_fast',
      message: `Слишком часто — попробуй через ${Math.ceil(ctx.ttl / 1000)} с`,
    }),
  });
  await app.register(fastifyWebsocket, { options: { maxPayload: 4096 } });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) {
      req.log.error({ err }, 'request failed');
      return reply.code(500).send({ code: 'internal', message: 'Что-то сломалось — попробуй ещё раз' });
    }
    const code = status === 429 ? 'too_fast' : status === 404 ? 'not_found' : 'bad_request';
    return reply.code(status).send({ code, message: err.message });
  });

  app.get('/healthz', async (_req, reply) => {
    const db = await database.ping();
    return reply.code(db ? 200 : 503).send({ ok: db, db });
  });

  await app.register(catalogRoutes, { catalog, finder });
  await app.register(roomRoutes, { db, rooms, catalog, secureCookies });
  await app.register(meRoutes, { db, rooms, catalog, secureCookies });

  if (webDist && existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      // свои заголовки кэша ниже; встроенный max-age=0 их перебивал бы
      cacheControl: false,
      setHeaders(res, path) {
        // index.html всегда свежий, файлы сборки с хэшем в имени — навсегда
        res.setHeader(
          'cache-control',
          /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache',
        );
      },
    });
  }
  // SPA: /r/<код> и прочие адреса страниц — тот же index.html; неизвестный /api — 404 в JSON
  app.setNotFoundHandler((req, reply) => {
    const page = req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/assets/');
    if (!page || !webDist || !existsSync(webDist)) {
      return reply.code(404).send({ code: 'not_found', message: 'Not found' });
    }
    return reply.header('cache-control', 'no-cache').sendFile('index.html');
  });

  // уборка базы: сразу и потом раз в час
  let cleanupTimer: ReturnType<typeof setInterval> | undefined;
  if (cleanupEveryMs > 0) {
    const run = () => cleanup(db).catch((err) => app.log.error({ err }, 'cleanup failed'));
    app.addHook('onReady', async () => {
      void run();
      cleanupTimer = setInterval(run, cleanupEveryMs);
      cleanupTimer.unref();
    });
  }

  app.addHook('onClose', async () => {
    clearInterval(cleanupTimer);
    await rooms.close();
  });

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    rooms: Rooms;
    database: Database;
  }
}
