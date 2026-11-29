import { sql } from 'drizzle-orm';
import type { Db } from './index';

/** Уборка: просроченные коды связи, давно забытые комнаты, сессии и зрители без устройств, старый чат. */
export async function cleanup(db: Db): Promise<void> {
  await db.execute(sql`delete from link_codes where expires_at < now()`);
  await db.execute(sql`delete from rooms where active_at < now() - interval '180 days'`);
  await db.execute(sql`delete from chat_messages where created_at < now() - interval '90 days'`);
  await db.execute(sql`delete from sessions where last_seen_at < now() - interval '400 days'`);
  await db.execute(sql`
    delete from viewers v
    where v.created_at < now() - interval '1 day'
      and not exists (select 1 from sessions s where s.viewer_id = v.id)`);
}
