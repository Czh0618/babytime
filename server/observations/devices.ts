import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import type { ObservationDevice } from "../../src/domain/observations.ts";
import type { BotDataSnapshot } from "../bot/types.ts";
import type { ObservationStore, Row } from "./store.ts";

export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const cipherKey = (secret: string) => createHash("sha256").update(`babytime-observation-credential:${secret}`).digest();
export function encryptToken(token: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cipherKey(secret), iv);
  const body = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64url")}:${cipher.getAuthTag().toString("base64url")}:${body.toString("base64url")}`;
}
export function decryptToken(encoded: unknown, secret: string): string | null {
  if (typeof encoded !== "string" || !encoded.startsWith("v1:")) return null;
  const [, ivB64, tagB64, bodyB64] = encoded.split(":");
  if (!ivB64 || !tagB64 || !bodyB64) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", cipherKey(secret), Buffer.from(ivB64, "base64url"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(bodyB64, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
export class ObservationError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const fail = (status: number, message: string): never => { throw new ObservationError(status, message); };
export const profileExists = (data: BotDataSnapshot, id: string) => data.profiles.some((profile) => profile.id === id);
const label = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.trim().length <= 100;

export function createDevice(store: ObservationStore, data: BotDataSnapshot, body: Row, now: number, secret: string) {
  if (!label(body.name)) return fail(400, "请填写设备名称。");
  const babyId = body.babyId ?? null;
  const room = body.room ?? null;
  if ((babyId === null) === (room === null) || (babyId !== null && (typeof babyId !== "string" || !profileExists(data, babyId))) || (room !== null && !label(room))) return fail(400, "请选择有效宝宝或房间。");
  const interval = body.heartbeatIntervalMs ?? null;
  if (interval !== null && (!Number.isInteger(interval) || interval < 10000 || interval > 86400000)) return fail(400, "心跳间隔无效。");
  const id = randomUUID();
  const token = randomBytes(32).toString("base64url");
  store.db.prepare("insert into observation_devices (id,name,token_hash,token_enc,baby_id,room,binding_version,status,heartbeat_interval_ms) values (?,?,?,?,?,?,1,'active',?)").run(id, body.name.trim(), tokenHash(token), encryptToken(token, secret), babyId, room?.trim() ?? null, interval);
  return { device: getDevice(store, id, now)!, token };
}
export function getDeviceRow(store: ObservationStore, id: string): Row | undefined { return store.db.prepare("select * from observation_devices where id = ?").get(id) as Row | undefined; }
export function authenticateDevice(store: ObservationStore, token: string): Row | undefined {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  return store.db.prepare("select * from observation_devices where token_hash = ?").get(tokenHash(token)) as Row | undefined;
}
export function getDevice(store: ObservationStore, id: string, now: number): ObservationDevice | undefined {
  const row = getDeviceRow(store, id); if (!row) return undefined;
  const interval = row.heartbeat_interval_ms as number | null;
  const heartbeats = store.db.prepare("select occurred_at from observation_events where device_id = ? and binding_version = ? and kind = 'heartbeat' and occurred_at is not null order by occurred_at").all(id, row.binding_version) as Row[];
  const gaps: Array<{ from: string; to: string }> = [];
  if (interval) {
    const times = heartbeats.map((item) => Date.parse(item.occurred_at)).filter(Number.isFinite).sort((a, b) => a - b);
    for (let i = 1; i < times.length; i++) if (times[i]! - times[i - 1]! > interval * 2) gaps.push({ from: new Date(times[i - 1]! + interval * 2).toISOString(), to: new Date(times[i]!).toISOString() });
    const last = times.at(-1);
    if (last !== undefined && now - last > interval * 2) gaps.push({ from: new Date(last + interval * 2).toISOString(), to: new Date(now).toISOString() });
  }
  return { id: row.id, name: row.name, babyId: row.baby_id, room: row.room, bindingVersion: row.binding_version, status: row.status, heartbeatIntervalMs: interval, lastHeartbeatAt: row.last_heartbeat_at, lastEventAt: row.last_event_at, clockSkewMs: row.clock_skew_ms, coverage: !interval || !heartbeats.length ? "unknown" : gaps.length && Date.parse(gaps.at(-1)!.to) === now ? "interrupted" : "covered", gaps };
}
export function updateDevice(store: ObservationStore, data: BotDataSnapshot, id: string, body: Row, now: number, secret: string) {
  const row = getDeviceRow(store, id); if (!row) return fail(404, "设备不存在。");
  if (row.status === "revoked") return fail(409, "设备已撤销。");
  if (Object.keys(body).some((key) => !["name", "babyId", "room", "status"].includes(key))) return fail(400, "设备字段无效。");
  const bindingChange = "babyId" in body || "room" in body;
  const babyId = bindingChange ? (body.babyId ?? null) : row.baby_id;
  const room = bindingChange ? (body.room ?? null) : row.room;
  const status = body.status ?? row.status;
  if (bindingChange && ((babyId === null) === (room === null) || (babyId !== null && (typeof babyId !== "string" || !profileExists(data, babyId))) || (room !== null && !label(room)))) return fail(400, "请选择有效宝宝或房间。");
  if (!bindingChange && status === "active" && (!babyId && !room || babyId && !profileExists(data, babyId))) return fail(409, "请先重新绑定设备。");
  if (!["active", "paused", "revoked"].includes(status) || (body.name !== undefined && !label(body.name))) return fail(400, "设备字段无效。");
  const changed = babyId !== row.baby_id || room !== row.room;
  const token = changed ? randomBytes(32).toString("base64url") : undefined;
  const tokenEnc = status === "revoked" ? null : token ? encryptToken(token, secret) : row.token_enc ?? null;
  store.db.prepare("update observation_devices set name=?, baby_id=?, room=?, status=?, binding_version=binding_version+?, token_hash=?, token_enc=?, last_heartbeat_at=case when ? then null else last_heartbeat_at end, last_event_at=case when ? then null else last_event_at end, clock_skew_ms=case when ? then null else clock_skew_ms end where id=?").run(body.name?.trim() ?? row.name, babyId, room, status, changed ? 1 : 0, token ? tokenHash(token) : row.token_hash, tokenEnc, changed ? 1 : 0, changed ? 1 : 0, changed ? 1 : 0, id);
  if (changed || status !== "active") store.db.prepare("delete from observation_iphone_credentials where device_id=?").run(id);
  if (changed) store.db.prepare("update observation_device_status set last_test_id=null,last_test_at=null,last_received_at=null,last_received_kind=null where device_id=?").run(id);
  return { device: getDevice(store, id, now)!, ...(token ? { token } : {}) };
}
export function rotateDeviceCredential(store: ObservationStore, id: string, secret: string) {
  const row = getDeviceRow(store, id); if (!row) return fail(404, "设备不存在。");
  if (row.status === "revoked") return fail(409, "设备已撤销。");
  const token = randomBytes(32).toString("base64url");
  store.db.prepare("update observation_devices set token_hash=?, token_enc=? where id=?").run(tokenHash(token), encryptToken(token, secret), id);
  return { token, bindingVersion: row.binding_version as number };
}
export function deleteDevice(store: ObservationStore, id: string) {
  const row = getDeviceRow(store, id); if (!row) return fail(404, "设备不存在。");
  if (row.status !== "revoked") return fail(409, "请先撤销设备后再删除。");
  store.transaction(() => {
    store.db.prepare("delete from observation_iphone_credentials where device_id=?").run(id);
    store.db.prepare("delete from observation_tests where device_id=?").run(id);
    store.db.prepare("delete from observation_device_status where device_id=?").run(id);
    store.db.prepare("delete from observation_candidate_events where event_id in (select id from observation_events where device_id=?)").run(id);
    store.db.prepare("delete from observation_events where device_id=?").run(id);
    store.db.prepare("delete from observation_candidates where not exists (select 1 from observation_candidate_events ce where ce.candidate_id=observation_candidates.id)").run();
    store.db.prepare("delete from observation_devices where id=?").run(id);
  });
  return { deleted: true, id };
}
