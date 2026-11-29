import type { FastifyInstance } from 'fastify';
import { isPlayable } from '@wtgt/shared';
import type { Catalog } from '../catalog/anilibria';
import type { Finder } from '../catalog/search';
import { notFound, sourceError } from './errors';

/** Столько тайтлов за один запрос /api/counts. */
const COUNTS_MAX = 20;

/** Каталог: релизы, поиск, подборки главной, жанры, случайный тайтл. */
export async function catalogRoutes(
  app: FastifyInstance,
  { catalog, finder }: { catalog: Catalog; finder?: Finder },
) {
  app.get<{ Params: { alias: string }; Querystring: { fresh?: string } }>(
    '/api/release/:alias',
    async (req, reply) => {
      try {
        return await catalog.get(req.params.alias, { fresh: req.query.fresh === '1' });
      } catch (e) {
        return sourceError(reply, e);
      }
    },
  );

  // сколько серий сейчас у тайтлов — для метки «+1 серия»
  app.get<{ Querystring: { alias?: string | string[] } }>('/api/counts', async (req) => {
    const list = [req.query.alias ?? []].flat().slice(0, COUNTS_MAX);
    const counts: Record<string, number> = {};
    await Promise.all(
      list.map(async (alias) => {
        try {
          counts[alias] = (await catalog.get(alias)).episodes.filter(isPlayable).length;
        } catch {
          // источник не ответил — метки просто не будет
        }
      }),
    );
    return counts;
  });

  if (!finder) return;

  app.get<{ Querystring: { q?: string } }>('/api/search', async (req, reply) => {
    try {
      return await finder.search(req.query.q ?? '');
    } catch (e) {
      return sourceError(reply, e);
    }
  });
  app.get('/api/home', async (_req, reply) => {
    try {
      return await finder.home();
    } catch (e) {
      return sourceError(reply, e);
    }
  });
  app.get<{ Params: { id: string }; Querystring: { page?: string } }>(
    '/api/genre/:id',
    async (req, reply) => {
      const id = Number(req.params.id);
      const page = Math.min(100, Math.max(1, Number(req.query.page) || 1));
      if (!Number.isInteger(id) || id <= 0) return notFound(reply, 'Нет такого жанра');
      try {
        return await finder.genre(id, page);
      } catch (e) {
        return sourceError(reply, e);
      }
    },
  );
  app.get('/api/random', async (_req, reply) => {
    try {
      return await finder.random();
    } catch (e) {
      return sourceError(reply, e);
    }
  });
  app.get('/api/latest', async (_req, reply) => {
    try {
      return await finder.latest();
    } catch (e) {
      return sourceError(reply, e);
    }
  });
}
