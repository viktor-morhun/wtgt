import type { FastifyReply } from 'fastify';
import type { ZodError } from 'zod';
import { CatalogError } from '../catalog/anilibria';

/** Ошибка источника (AniLibria, YummyAnime) → 404 или 502 с понятным сообщением. */
export function sourceError(reply: FastifyReply, e: unknown) {
  const err = e instanceof CatalogError ? e : new CatalogError('unavailable', 'Источник не отвечает');
  return reply.code(err.code === 'not_found' ? 404 : 502).send({ code: err.code, message: err.message });
}

export const badRequest = (reply: FastifyReply, err?: ZodError, message = 'Непонятный запрос') =>
  reply.code(400).send({ code: 'bad_request', message: err?.issues[0]?.message ?? message });

export const notFound = (reply: FastifyReply, message: string) =>
  reply.code(404).send({ code: 'not_found', message });
