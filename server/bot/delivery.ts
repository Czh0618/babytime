import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { PushError, validatePushSubscription, type PushSubscriptionData } from "./push.ts";

type Row = Record<string, unknown>;
export type DeliverySubscription = PushSubscriptionData & { id: string };
export type DeliveryItem = { id: string; messageId: string; babyId: string; channel: string; subscription: DeliverySubscription };

export function openDeliveryStore(db: DatabaseSync, clock: () => number = Date.now) {
  db.exec(`
    create table if not exists bot_push_subscriptions (
      id text primary key, endpoint text not null unique, p256dh text not null, auth text not null,
      active integer not null, updated_ms integer not null, version integer not null default 1
    );
    create table if not exists bot_processed_messages (
      message_id text primary key, baby_id text not null, processed_ms integer not null, processed_by text not null
    );
    create table if not exists bot_deliveries (
      id text primary key, message_id text not null, baby_id text not null, subscription_id text not null,
      channel text not null, status text not null, attempts integer not null default 0, next_ms integer not null,
      expires_ms integer not null, lease_token text, lease_until integer,
      unique(message_id, subscription_id, channel)
    );
    create index if not exists bot_deliveries_due on bot_deliveries(status, next_ms, lease_until);
  `);
  const subscriptionFromRow = (r: Row): DeliverySubscription => ({ id: String(r.id), endpoint: String(r.endpoint), keys: { p256dh: String(r.p256dh), auth: String(r.auth) } });
  function subscribe(value: PushSubscriptionData): DeliverySubscription {
    const sub = validatePushSubscription(value);
    db.prepare(`insert into bot_push_subscriptions (id, endpoint, p256dh, auth, active, updated_ms) values (?, ?, ?, ?, 1, ?)
      on conflict(endpoint) do update set p256dh=excluded.p256dh, auth=excluded.auth, active=1, updated_ms=excluded.updated_ms, version=bot_push_subscriptions.version+1`)
      .run(randomUUID(), sub.endpoint, sub.keys.p256dh, sub.keys.auth, clock());
    return subscriptionFromRow(db.prepare("select * from bot_push_subscriptions where endpoint = ?").get(sub.endpoint) as Row);
  }
  function unsubscribe(id: string): boolean {
    db.exec("savepoint bot_unsubscribe");
    try {
      const changed = db.prepare("delete from bot_push_subscriptions where id=?").run(id).changes;
      db.prepare("update bot_deliveries set status='cancelled', lease_token=null, lease_until=null where subscription_id=? and status in ('pending','sending')").run(id);
      db.exec("release bot_unsubscribe");
      return Number(changed) > 0;
    } catch (error) {
      db.exec("rollback to bot_unsubscribe; release bot_unsubscribe");
      throw error;
    }
  }
  function unsubscribeEndpoint(endpoint: string): boolean {
    const row = db.prepare("select id from bot_push_subscriptions where endpoint=? and active=1").get(endpoint) as Row | undefined;
    return row ? unsubscribe(String(row.id)) : false;
  }
  function enqueue(messageId: string, babyId: string, expiresMs: number): number {
    if (!Number.isSafeInteger(expiresMs)) throw new Error("无效的投递过期时间");
    return Number(db.prepare(`insert or ignore into bot_deliveries (id, message_id, baby_id, subscription_id, channel, status, next_ms, expires_ms)
      select lower(hex(randomblob(16))), m.id, m.baby_id, s.id, 'web-push', 'pending', ?, ?
      from bot_messages m cross join bot_push_subscriptions s
      where m.id=? and m.baby_id=? and m.source='proactive' and m.deleted_ms is null and s.active=1
      and ? > ? and not exists (select 1 from bot_processed_messages p where p.message_id=m.id)`)
      .run(clock(), expiresMs, messageId, babyId, expiresMs, clock()).changes);
  }
  function markProcessed(babyId: string, messageId: string, processedBy: string): boolean {
    if (!processedBy || processedBy.length > 200) throw new Error("无效的处理人");
    db.exec("savepoint bot_mark_processed");
    try {
      const changed = db.prepare(`insert or ignore into bot_processed_messages (message_id,baby_id,processed_ms,processed_by)
        select id,baby_id,?,? from bot_messages where id=? and baby_id=? and source='proactive' and deleted_ms is null`)
        .run(clock(), processedBy, messageId, babyId).changes;
      db.prepare("update bot_deliveries set status='cancelled', lease_token=null, lease_until=null where message_id=? and baby_id=? and status in ('pending','sending')").run(messageId, babyId);
      db.exec("release bot_mark_processed");
      return Number(changed) > 0;
    } catch (error) {
      db.exec("rollback to bot_mark_processed; release bot_mark_processed");
      throw error;
    }
  }
  function getProcessed(babyId: string, messageId: string): { processedMs: number; processedBy: string } | null {
    const row = db.prepare("select processed_ms, processed_by from bot_processed_messages where baby_id=? and message_id=?").get(babyId, messageId) as Row | undefined;
    return row ? { processedMs: Number(row.processed_ms), processedBy: String(row.processed_by) } : null;
  }
  function listDeliveries() {
    return (db.prepare("select id, message_id, baby_id, subscription_id, channel, status, attempts, next_ms, expires_ms from bot_deliveries order by rowid").all() as Row[]).map((r) => ({ id: String(r.id), messageId: String(r.message_id), babyId: String(r.baby_id), subscriptionId: String(r.subscription_id), channel: String(r.channel), status: String(r.status), attempts: Number(r.attempts), nextMs: Number(r.next_ms), expiresMs: Number(r.expires_ms) }));
  }
  async function dispatch(send: (item: DeliveryItem) => Promise<void>, limit = 100): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("无效的投递数量");
    let count = 0;
    while (count < limit) {
      const now = clock();
      db.prepare(`update bot_deliveries set status='cancelled', lease_token=null, lease_until=null where status in ('pending','sending') and
        (expires_ms<=? or not exists (select 1 from bot_push_subscriptions s where s.id=subscription_id and s.active=1)
        or exists (select 1 from bot_processed_messages p where p.message_id=bot_deliveries.message_id))`).run(now);
      const token = randomUUID();
      const row = db.prepare(`update bot_deliveries set status='sending', lease_token=?, lease_until=?, attempts=attempts+1 where id=(
        select id from bot_deliveries where (status='pending' and next_ms<=?) or (status='sending' and lease_until<=?) order by next_ms, id limit 1
      ) returning *`).get(token, now + 30_000, now, now) as Row | undefined;
      if (!row) break;
      const sub = db.prepare("select * from bot_push_subscriptions where id=? and active=1").get(String(row.subscription_id)) as Row | undefined;
      if (!sub) continue;
      const item = { id: String(row.id), messageId: String(row.message_id), babyId: String(row.baby_id), channel: String(row.channel), subscription: subscriptionFromRow(sub) };
      try {
        await send(item);
        db.prepare("update bot_deliveries set status='sent', lease_token=null, lease_until=null where id=? and lease_token=? and status='sending'").run(item.id, token);
      } catch (error) {
        if (error instanceof PushError && (error.status === 404 || error.status === 410)) {
          const current = db.prepare(`select s.version from bot_push_subscriptions s join bot_deliveries d on d.subscription_id=s.id
            where d.id=? and d.status='sending' and d.lease_token=? and s.active=1`).get(item.id, token) as Row | undefined;
          if (current && Number(current.version) === Number(sub.version)) unsubscribe(item.subscription.id);
          else if (current) db.prepare("update bot_deliveries set status='pending', next_ms=?, lease_token=null, lease_until=null where id=? and lease_token=?").run(clock(), item.id, token);
        } else {
          const delay = Math.min(30_000 * 2 ** Math.min(Number(row.attempts) - 1, 10), 6 * 60 * 60 * 1000);
          db.prepare("update bot_deliveries set status='pending', next_ms=?, lease_token=null, lease_until=null where id=? and lease_token=? and status='sending'").run(clock() + delay, item.id, token);
        }
      }
      count++;
    }
    return count;
  }
  function cancelMessage(id: string) {
    db.prepare("update bot_deliveries set status='cancelled', lease_token=null, lease_until=null where message_id=? and status in ('pending','sending')").run(id);
  }
  function reset() {
    db.exec("delete from bot_deliveries; delete from bot_push_subscriptions; delete from bot_processed_messages");
  }
  return { subscribe, unsubscribe, unsubscribeEndpoint, enqueue, markProcessed, getProcessed, listDeliveries, dispatch, cancelMessage, reset };
}
