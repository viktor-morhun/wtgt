import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Me } from '@wtgt/shared';
import type { Db } from '../db';
import { createViewer, viewerBySession } from '../db/viewers';

/** Кука сессии устройства: случайный токен, httpOnly — скрипты страницы его не видят. */
export const SESSION_COOKIE = 'wtgt_sid';
const YEAR_S = 365 * 24 * 3600;

declare module 'fastify' {
  interface FastifyRequest {
    /** зритель этого запроса, когда уже найден (кэш на время запроса) */
    viewerCache?: Me | null;
  }
}

export function setSessionCookie(reply: FastifyReply, token: string, secure: boolean): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: YEAR_S,
  });
}

/** Зритель по куке; null — куки нет или сессия неизвестна. */
export async function findViewer(db: Db, req: FastifyRequest): Promise<Me | null> {
  if (req.viewerCache !== undefined) return req.viewerCache;
  const token = req.cookies[SESSION_COOKIE];
  req.viewerCache = token ? await viewerBySession(db, token) : null;
  return req.viewerCache;
}

/** Зритель по куке, а если его нет — новый: без аккаунта, кука на год. */
export async function requireViewer(
  db: Db,
  req: FastifyRequest,
  reply: FastifyReply,
  secure: boolean,
): Promise<Me> {
  const found = await findViewer(db, req);
  if (found) return found;
  const { token, me } = await createViewer(db);
  setSessionCookie(reply, token, secure);
  req.viewerCache = me;
  return me;
}
