import type { FastifyInstance } from 'fastify';
import {
  createRoomSchema,
  isPlayable,
  parseAlias,
  parseClientMessage,
  type ServerMessage,
} from '@wtgt/shared';
import type { Catalog } from '../catalog/anilibria';
import type { Db } from '../db';
import type { Client, Hub } from '../rooms/hub';
import type { Rooms } from '../rooms/registry';
import { badRequest, notFound, sourceError } from './errors';
import { findViewer, requireViewer } from './session';

/** Ping по WS чаще таймаута простоя Traefik, заодно отсекает зависшие соединения. */
const HEARTBEAT_MS = 25_000;
/** Код закрытия WS: комнаты нет и создать нельзя (неверный код или нет мест). */
export const WS_CLOSE_NO_ROOM = 4404;

type Deps = { db: Db; rooms: Rooms; catalog: Catalog; secureCookies: boolean };

export async function roomRoutes(app: FastifyInstance, { db, rooms, catalog, secureCookies }: Deps) {
  // пустое тело — комната без тайтла; { alias, episodeId?, position? } — сразу с ним
  app.post(
    '/api/rooms',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const body = createRoomSchema.safeParse(req.body ?? null);
      if (!body.success) return badRequest(reply, body.error);
      const me = await requireViewer(db, req, reply, secureCookies);
      if (!body.data?.alias) return { code: await rooms.create(me.id) };
      const alias = parseAlias(body.data.alias);
      if (!alias) return notFound(reply, 'Релиз не найден');
      let release;
      try {
        release = await catalog.get(alias);
      } catch (e) {
        return sourceError(reply, e);
      }
      if (!release.episodes.some(isPlayable)) return notFound(reply, 'В релизе нет доступных серий');
      const code = await rooms.create(me.id, {
        release,
        episodeId: body.data.episodeId,
        position: body.data.position,
      });
      return { code };
    },
  );

  app.get<{ Querystring: { room?: string } }>('/ws', { websocket: true }, async (socket, req) => {
    const code = req.query.room ?? '';
    const client: Client = {
      send: (msg: ServerMessage) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
      },
    };
    // пока комната читается из базы, сообщения копятся, потом обрабатываются по порядку
    let hub: Hub | null = null;
    const early: string[] = [];
    const onMessage = (raw: string) => {
      const msg = parseClientMessage(raw);
      if (!msg) return client.send({ type: 'error', code: 'bad_request', message: 'Непонятная команда' });
      hub!.handle(client, msg).catch((err) => req.log.error({ err }, 'ws command failed'));
    };
    socket.on('message', (data) => (hub ? onMessage(String(data)) : early.push(String(data))));

    let closed = false;
    let alive = true;
    socket.on('pong', () => (alive = true));
    const heartbeat = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, HEARTBEAT_MS);
    socket.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      if (hub) rooms.leave(code, client);
    });

    try {
      const viewer = await findViewer(db, req);
      hub = await rooms.join(code, client, viewer?.id ?? null);
    } catch (err) {
      req.log.error({ err }, 'room join failed');
    }
    if (!hub) {
      clearInterval(heartbeat);
      return socket.close(WS_CLOSE_NO_ROOM, 'no room');
    }
    // ушёл, пока комната открывалась
    if (closed) return rooms.leave(code, client);
    for (const raw of early.splice(0)) onMessage(raw);
  });
}
