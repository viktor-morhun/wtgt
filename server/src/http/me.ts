import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  isPlayable,
  isRoomCode,
  nameSchema,
  type LinkCode,
  type Me,
  type MyRoom,
  type MyTitle,
} from '@wtgt/shared';
import type { Catalog } from '../catalog/anilibria';
import type { Db } from '../db';
import { importLegacy, legacySchema } from '../db/legacy';
import { forgetTitle, history, seenEpisodes } from '../db/progress';
import { forgetRoom, viewerRoomList } from '../db/rooms';
import { createLinkCode, redeemLinkCode, setName } from '../db/viewers';
import type { Rooms } from '../rooms/registry';
import { badRequest, notFound } from './errors';
import { requireViewer } from './session';

/** Для стольких недавних тайтлов истории проверяем, не вышли ли новые серии. */
const FRESH_CHECK = 20;

type Deps = { db: Db; rooms: Rooms; catalog: Catalog; secureCookies: boolean };

/** Зритель без аккаунта: ник, его комнаты и история, связывание устройств. */
export async function meRoutes(app: FastifyInstance, { db, rooms, catalog, secureCookies }: Deps) {
  const viewer = (req: Parameters<typeof requireViewer>[1], reply: Parameters<typeof requireViewer>[2]) =>
    requireViewer(db, req, reply, secureCookies);

  app.get('/api/me', async (req, reply): Promise<Me> => viewer(req, reply));

  app.patch('/api/me', async (req, reply) => {
    const body = z.object({ name: nameSchema }).safeParse(req.body);
    if (!body.success) return badRequest(reply, body.error, 'Ник — от 1 до 24 символов');
    const me = await viewer(req, reply);
    await setName(db, me.id, body.data.name);
    return { ...me, name: body.data.name } satisfies Me;
  });

  // комнаты, где зритель был, — с тем, где в них остановились (с любого устройства)
  app.get('/api/me/rooms', async (req, reply): Promise<MyRoom[]> => {
    const me = await viewer(req, reply);
    const list = await viewerRoomList(db, me.id);
    return Promise.all(
      list.map(async (r) => {
        const live = rooms.live(r.code);
        const alias = live ? live.alias : r.alias;
        const episodeId = live ? live.episodeId : r.episodeId;
        const position = live ? live.position : r.position;
        const room: MyRoom = {
          code: r.code,
          alias,
          title: null,
          poster: null,
          ordinal: null,
          position,
          duration: 0,
          lastVisitAt: r.lastVisitAt.toISOString(),
        };
        if (!alias) return room;
        try {
          const release = await catalog.get(alias);
          const ep = release.episodes.find((e) => e.id === episodeId);
          return {
            ...room,
            title: release.title,
            poster: release.poster,
            ordinal: ep?.ordinal ?? null,
            duration: ep?.duration ?? 0,
          };
        } catch {
          return room;
        }
      }),
    );
  });

  app.delete<{ Params: { code: string } }>('/api/me/rooms/:code', async (req, reply) => {
    if (!isRoomCode(req.params.code)) return notFound(reply, 'Нет такой комнаты');
    const me = await viewer(req, reply);
    await forgetRoom(db, me.id, req.params.code);
    return reply.code(204).send();
  });

  // история по тайтлам; у недавних — сколько серий вышло с прошлого просмотра
  app.get('/api/me/history', async (req, reply): Promise<MyTitle[]> => {
    const me = await viewer(req, reply);
    const rows = await history(db, me.id);
    return Promise.all(
      rows.map(async (r, i) => {
        let fresh = 0;
        if (i < FRESH_CHECK && r.episodesCount !== null) {
          try {
            const now = (await catalog.get(r.alias)).episodes.filter(isPlayable).length;
            fresh = Math.max(0, now - r.episodesCount);
          } catch {
            // источник не ответил — без метки
          }
        }
        return {
          alias: r.alias,
          title: r.title,
          poster: r.poster,
          episodeId: r.episodeId,
          ordinal: r.ordinal,
          position: r.position,
          duration: r.duration,
          dub: r.dub,
          updatedAt: r.updatedAt.toISOString(),
          watched: r.watched,
          fresh,
        };
      }),
    );
  });

  // сколько просмотрено в каждой серии тайтла — для отметок в списке серий
  app.get<{ Params: { alias: string } }>('/api/me/history/:alias/seen', async (req, reply) => {
    const me = await viewer(req, reply);
    return seenEpisodes(db, me.id, req.params.alias);
  });

  app.delete<{ Params: { alias: string } }>('/api/me/history/:alias', async (req, reply) => {
    const me = await viewer(req, reply);
    await forgetTitle(db, me.id, req.params.alias);
    return reply.code(204).send();
  });

  // старые данные из браузера (до серверной истории) — один раз при первом заходе нового клиента
  app.post(
    '/api/me/import',
    { bodyLimit: 256 * 1024, config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const body = legacySchema.safeParse(req.body);
      if (!body.success) return badRequest(reply, body.error);
      const me = await viewer(req, reply);
      return { imported: await importLegacy(db, me.id, body.data) };
    },
  );

  // связать ещё одно устройство: здесь — код, там — ввести его
  app.post(
    '/api/me/link',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const me = await viewer(req, reply);
      const { code, expiresAt } = await createLinkCode(db, me.id);
      return { code, expiresAt: expiresAt.toISOString() } satisfies LinkCode;
    },
  );

  app.post(
    '/api/me/link/redeem',
    // перебор кодов: не больше 10 попыток в минуту с адреса
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const body = z.object({ code: z.string().trim().toLowerCase().refine(isRoomCode) }).safeParse(req.body);
      if (!body.success) return badRequest(reply, undefined, 'Код — 6 символов');
      const me = await viewer(req, reply);
      const linked = await redeemLinkCode(db, body.data.code, me.id);
      if (!linked) return notFound(reply, 'Код не найден или устарел');
      req.viewerCache = linked;
      return linked satisfies Me;
    },
  );
}
