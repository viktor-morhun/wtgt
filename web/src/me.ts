import { useSyncExternalStore } from 'react';
import type { LinkCode, Me, MyRoom, MyTitle } from '@wtgt/shared';
import { getSettings, setSettings } from './settings';

/**
 * Зритель на сервере: ник, комнаты, история. Без аккаунта — сервер узнаёт устройство по куке сессии;
 * несколько устройств связываются кодом. В браузере — только кэш на время вкладки.
 */
type State = {
  me: Me | null;
  rooms: MyRoom[] | null;
  history: MyTitle[] | null;
  error: string | null;
};

/** Серия досмотрена, если позади столько её длительности (титры не в счёт) — как на сервере. */
export const WATCHED = 0.9;

let state: State = { me: null, rooms: null, history: null, error: null };
const subs = new Set<() => void>();

function set(patch: Partial<State>): void {
  state = { ...state, ...patch };
  for (const f of subs) f();
}

export class ApiError extends Error {}

/** Запрос к API: JSON туда и обратно, ошибка — с сообщением сервера. */
export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: init.method ?? 'GET',
      headers: init.body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch {
    throw new ApiError('Нет связи с сервером');
  }
  if (res.status === 204) return undefined as T;
  const body = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) throw new ApiError(body?.message ?? 'Сервер не отвечает');
  return body as T;
}

/** Старые ключи localStorage — история до того, как её стал хранить сервер. */
const LEGACY = { rooms: 'wtgt.rooms', history: 'wtgt.history' } as const;

/** Что раньше хранилось только в этом браузере — один раз переносим на сервер. */
async function importLegacy(): Promise<void> {
  let rooms: unknown;
  let history: unknown;
  try {
    rooms = JSON.parse(localStorage.getItem(LEGACY.rooms) ?? 'null');
    history = JSON.parse(localStorage.getItem(LEGACY.history) ?? 'null');
  } catch {
    return;
  }
  if (!Array.isArray(rooms) && !Array.isArray(history)) return;
  await api('/api/me/import', {
    method: 'POST',
    body: { rooms: Array.isArray(rooms) ? rooms : [], history: Array.isArray(history) ? history : [] },
  });
  try {
    localStorage.removeItem(LEGACY.rooms);
    localStorage.removeItem(LEGACY.history);
  } catch {
    // не удалилось — сервер всё равно возьмёт из двух записей свежую
  }
}

let booting: Promise<void> | null = null;

/** При загрузке страницы: кто я (сервер ставит куку новому устройству), старые данные — на сервер. */
export function initMe(): Promise<void> {
  booting ??= (async () => {
    try {
      const me = await api<Me>('/api/me');
      set({ me, error: null });
      const local = getSettings().name.trim();
      // ник: сервер главнее; на сервере ещё нет, а в браузере есть — отправляем
      if (me.name) setSettings({ name: me.name });
      else if (local) await saveName(local);
      await importLegacy().catch(() => {});
    } catch (e) {
      set({ error: (e as Error).message });
      booting = null;
    }
  })();
  return booting;
}

/** Ник — на сервер и в кэш браузера (для мгновенного показа). */
export async function saveName(name: string): Promise<void> {
  setSettings({ name });
  try {
    const me = await api<Me>('/api/me', { method: 'PATCH', body: { name } });
    set({ me });
  } catch {
    // нет связи — ник уйдёт с «Присоединиться» в комнате, сервер запишет его оттуда
  }
}

export async function refreshRooms(): Promise<void> {
  await initMe();
  try {
    set({ rooms: await api<MyRoom[]>('/api/me/rooms') });
  } catch (e) {
    set({ error: (e as Error).message });
  }
}

export async function refreshHistory(): Promise<void> {
  await initMe();
  try {
    set({ history: await api<MyTitle[]>('/api/me/history') });
  } catch (e) {
    set({ error: (e as Error).message });
  }
}

export async function removeRoom(code: string): Promise<void> {
  set({ rooms: state.rooms?.filter((r) => r.code !== code) ?? null });
  await api(`/api/me/rooms/${encodeURIComponent(code)}`, { method: 'DELETE' }).catch(refreshRooms);
}

export async function removeTitle(alias: string): Promise<void> {
  set({ history: state.history?.filter((t) => t.alias !== alias) ?? null });
  await api(`/api/me/history/${encodeURIComponent(alias)}`, { method: 'DELETE' }).catch(refreshHistory);
}

/** Сколько просмотрено в каждой серии тайтла — для отметок в списке серий. */
export const fetchSeen = (alias: string) =>
  api<Record<string, number>>(`/api/me/history/${encodeURIComponent(alias)}/seen`);

/** Код, чтобы связать ещё одно устройство с этим зрителем. */
export const createLink = () => api<LinkCode>('/api/me/link', { method: 'POST' });

/** Ввести код с другого устройства: это устройство становится тем же зрителем, история — общей. */
export async function redeemLink(code: string): Promise<void> {
  const me = await api<Me>('/api/me/link/redeem', { method: 'POST', body: { code } });
  set({ me });
  if (me.name) setSettings({ name: me.name });
  await Promise.all([refreshRooms(), refreshHistory()]);
}

function subscribe(f: () => void): () => void {
  subs.add(f);
  return () => subs.delete(f);
}

export const useMe = (): State => useSyncExternalStore(subscribe, () => state);
export const getMe = (): Me | null => state.me;
