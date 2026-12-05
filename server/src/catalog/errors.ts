/** Источник не нашёл релиз (not_found) или не ответил (unavailable) — сообщение показывается зрителю. */
export class CatalogError extends Error {
  constructor(
    readonly code: 'not_found' | 'unavailable',
    message: string,
  ) {
    super(message);
  }
}
