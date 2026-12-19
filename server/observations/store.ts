import type { DatabaseSync } from "node:sqlite";

export const OBSERVATION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export type Row = Record<string, any>;

export function validCalendarTime(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second = "0"] = match;
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  date.setUTCHours(Number(hour), Number(minute), Number(second), 0);
  return date.getUTCFullYear() === Number(year) && date.getUTCMonth() === Number(month) - 1 && date.getUTCDate() === Number(day) && date.getUTCHours() === Number(hour) && date.getUTCMinutes() === Number(minute) && date.getUTCSeconds() === Number(second);
}

export function openObservationStore(db: DatabaseSync) {
  db.exec(`
    create table if not exists observation_devices (
      id text primary key, name text not null, token_hash text not null unique, token_enc text,
      baby_id text, room text, binding_version integer not null, status text not null,
      heartbeat_interval_ms integer, last_heartbeat_at text, last_event_at text, clock_skew_ms integer
    );
    create table if not exists observation_events (
      id text primary key, device_id text not null, event_id text not null,
      binding_version integer not null, kind text not null, occurred_at text, received_at text not null,
      body text, body_hash text not null, unique(device_id, event_id)
    );
    create index if not exists observation_events_device on observation_events(device_id, binding_version, kind, occurred_at);
    create table if not exists observation_candidates (
      id text primary key, baby_id text, room text, status text not null,
      version integer not null, record_id text, before_json text, after_json text
    );
    create table if not exists observation_candidate_events (
      candidate_id text not null, event_id text not null unique, primary key(candidate_id, event_id)
    );
    create table if not exists observation_iphone_credentials (
      token_hash text primary key, token_enc text, device_id text not null, binding_version integer not null,
      time_zone text not null, expires_at integer not null, activated integer not null default 0
    );
    create index if not exists observation_iphone_device on observation_iphone_credentials(device_id, activated);
    create table if not exists observation_device_status (
      device_id text primary key, revision integer not null default 0,
      last_test_id text, last_test_at text, last_received_at text, last_received_kind text
    );
    create table if not exists observation_tests (
      device_id text not null, binding_version integer not null, test_id text not null,
      received_at text not null, primary key(device_id, binding_version, test_id)
    );
    create index if not exists observation_events_received on observation_events(device_id, binding_version, received_at desc);
    insert or ignore into observation_device_status(device_id,last_received_at,last_received_kind)
      select d.id,
        (select e.received_at from observation_events e where e.device_id=d.id and e.binding_version=d.binding_version and e.kind in ('sound','heartbeat') order by e.received_at desc,e.rowid desc limit 1),
        (select e.kind from observation_events e where e.device_id=d.id and e.binding_version=d.binding_version and e.kind in ('sound','heartbeat') order by e.received_at desc,e.rowid desc limit 1)
      from observation_devices d;
    create trigger if not exists observation_status_device_insert after insert on observation_devices begin
      insert or ignore into observation_device_status(device_id) values(new.id);
    end;
    create trigger if not exists observation_status_device_update after update on observation_devices begin
      update observation_device_status set revision=revision+1 where device_id=new.id;
    end;
    create trigger if not exists observation_status_event_insert after insert on observation_events begin
      update observation_device_status set revision=revision+1, last_received_at=new.received_at,
        last_received_kind=new.kind where device_id=new.device_id;
    end;
    create trigger if not exists observation_status_candidate_update after update on observation_candidates begin
      update observation_device_status set revision=revision+1 where device_id in (
        select e.device_id from observation_candidate_events ce join observation_events e on e.id=ce.event_id where ce.candidate_id=new.id
      );
    end;
    create table if not exists observation_operations (
      operation_id text primary key, request_hash text not null, response text not null
    );
  `);
  for (const table of ["observation_devices", "observation_iphone_credentials"]) {
    const columns = new Set((db.prepare(`pragma table_info(${table})`).all() as Row[]).map((col) => col.name));
    if (!columns.has("token_enc")) db.exec(`alter table ${table} add column token_enc text`);
  }
  function transaction<T>(fn: () => T): T {
    db.exec("savepoint observation_write");
    try { const result = fn(); db.exec("release observation_write"); return result; }
    catch (error) { db.exec("rollback to observation_write; release observation_write"); throw error; }
  }
  function reset() { db.exec("delete from observation_iphone_credentials; delete from observation_tests; delete from observation_device_status; delete from observation_operations; delete from observation_candidate_events; delete from observation_candidates; delete from observation_events; delete from observation_devices"); }
  function purge(now: number) {
    const cutoff = new Date(now - OBSERVATION_RETENTION_MS).toISOString();
    return transaction(() => {
      db.prepare(`update observation_candidates set status = case when exists (
          select 1 from observation_candidate_events ce join observation_events e on e.id = ce.event_id
          where ce.candidate_id = observation_candidates.id and e.body is not null and e.received_at >= ?
        ) then 'pending' else 'expired' end, version = version + 1
        where status = 'pending' and id in (select ce.candidate_id from observation_candidate_events ce
        join observation_events e on e.id = ce.event_id where e.received_at < ? and e.body is not null)`).run(cutoff, cutoff);
      const cleared = Number(db.prepare("update observation_events set body = null, occurred_at = null where received_at < ? and body is not null").run(cutoff).changes);
      if (!cleared) return 0;
      db.exec(`update observation_candidates set before_json=null, after_json=null,
        status='expired', version=version+1 where status not in ('pending','expired')
        and not exists (select 1 from observation_candidate_events ce
          join observation_events e on e.id=ce.event_id
          where ce.candidate_id=observation_candidates.id and e.body is not null)`);
      const rows = db.prepare("select operation_id,response from observation_operations").all() as Row[];
      for (const row of rows) {
        const response = JSON.parse(row.response);
        let dirty = false;
        if (Array.isArray(response.candidate?.evidence)) {
          const kept = response.candidate.evidence.filter((event: Row) => event.receivedAt >= cutoff);
          if (kept.length !== response.candidate.evidence.length) {
            response.candidate.evidence = kept;
            dirty = true;
          }
        }
        if (Array.isArray(response.candidates)) {
          for (const item of response.candidates) {
            if (!Array.isArray(item?.evidence)) continue;
            const kept = item.evidence.filter((event: Row) => event.receivedAt >= cutoff);
            if (kept.length !== item.evidence.length) {
              item.evidence = kept;
              dirty = true;
            }
          }
        }
        if (dirty) {
          db.prepare("update observation_operations set response=? where operation_id=?").run(JSON.stringify(response), row.operation_id);
        }
      }
      return cleared;
    });
  }
  return { db, transaction, reset, purge };
}
export type ObservationStore = ReturnType<typeof openObservationStore>;
