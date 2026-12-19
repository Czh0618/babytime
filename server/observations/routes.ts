import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { BotPushFn } from "../bot/actions.ts";
import type { BotDataSnapshot } from "../bot/types.ts";
import { CRY_RESOLVED_COOLDOWN_MS, SOUND_GROUP_GAP_MS } from "../../src/domain/sound-events.ts";
import { authenticateDevice, createDevice, decryptToken, deleteDevice, encryptToken, getDevice, getDeviceRow, ObservationError, profileExists, rotateDeviceCredential, tokenHash, updateDevice } from "./devices.ts";
import { digest, listCandidates, resolveCandidate, resolveCandidateBatch, regroupPendingSounds } from "./candidates.ts";
import { openObservationStore, validCalendarTime, type Row } from "./store.ts";

export interface ObservationRouterDeps {
  db: DatabaseSync;
  loadData: () => BotDataSnapshot;
  pushRecords: BotPushFn;
  clock: () => number;
  readJsonBody: (req: IncomingMessage) => Promise<{ status?: number; error?: string; body?: Record<string, unknown> }>;
  send: (res: ServerResponse, status: number, body: unknown) => void;
  secretKey?: string;
}
const object = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = (status: number, message: string): never => { throw new ObservationError(status, message); };
function validInput(body: Row) {
  if (Object.keys(body).some((key) => !["eventId", "bindingVersion", "kind", "occurredAt", "timeZone", "data"].includes(key))) return false;
  if (typeof body.eventId !== "string" || !/^[\w-]{1,128}$/.test(body.eventId) || !Number.isSafeInteger(body.bindingVersion) || body.bindingVersion < 1 || !["sound", "heartbeat", "test"].includes(body.kind)) return false;
  if (typeof body.occurredAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(body.occurredAt) || !validCalendarTime(body.occurredAt) || !Number.isFinite(Date.parse(body.occurredAt))) return false;
  if (typeof body.timeZone !== "string" || body.timeZone.length > 100) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: body.timeZone }); } catch { return false; }
  if (body.data !== undefined && (!object(body.data) || Object.keys(body.data).some((key) => key !== "sound") || (body.data.sound !== undefined && !["cry", "other"].includes(body.data.sound)))) return false;
  if (["heartbeat", "test"].includes(body.kind) && body.data !== undefined && Object.keys(body.data).length) return false;
  return true;
}
export function createObservationRouter(deps: ObservationRouterDeps) {
  const store = openObservationStore(deps.db);
  const secret = deps.secretKey || randomBytes(32).toString("hex");
  function reconcileProfiles() {
    const ids = new Set(deps.loadData().profiles.map((profile) => profile.id));
    const rows = store.db.prepare("select id,baby_id from observation_devices where baby_id is not null").all() as Row[];
    store.transaction(() => {
      for (const row of rows) if (!ids.has(row.baby_id)) { store.db.prepare("delete from observation_iphone_credentials where device_id=?").run(row.id); store.db.prepare("update observation_device_status set last_test_id=null,last_test_at=null,last_received_at=null,last_received_kind=null where device_id=?").run(row.id); store.db.prepare("update observation_devices set baby_id=null,room=null,status=case when status='revoked' then status else 'paused' end,binding_version=binding_version+1,last_heartbeat_at=null,last_event_at=null,clock_skew_ms=null where id=?").run(row.id); }
    });
  }
  function recordTest(device: Row, testId: string, now: number) {
    const received = new Date(now).toISOString();
    const inserted = store.db.prepare("insert or ignore into observation_tests(device_id,binding_version,test_id,received_at) values(?,?,?,?)").run(device.id, device.binding_version, testId, received);
    if (inserted.changes) store.db.prepare("update observation_device_status set last_test_id=?,last_test_at=?,revision=revision+1 where device_id=?").run(testId, received, device.id);
  }
  function ingest(device: Row, body: Row, now: number, iphone: boolean) {
    const hash = digest(iphone ? { eventId: body.eventId, bindingVersion: body.bindingVersion, kind: body.kind } : body);
    const prior = store.db.prepare("select id,body_hash from observation_events where device_id=? and event_id=?").get(device.id, body.eventId as string) as Row | undefined;
    if (prior) {
      if (prior.body_hash !== hash) return fail(409, "事件编号对应的内容已变化。");
      return { status: 200, body: { id: prior.id } };
    }
    const id = randomUUID();
    store.transaction(() => {
      const at = new Date(body.occurredAt as string).toISOString();
      store.db.prepare("insert into observation_events (id,device_id,event_id,binding_version,kind,occurred_at,received_at,body,body_hash) values (?,?,?,?,?,?,?,?,?)").run(id, device.id, body.eventId as string, body.bindingVersion as number, body.kind as string, at, new Date(now).toISOString(), JSON.stringify(body), hash);
      const skew = now - Date.parse(at);
      const gaps = (getDevice(store, device.id, now)?.gaps ?? []).map(gap => ({ deviceId: device.id, ...gap }));
      store.db.prepare("update observation_devices set clock_skew_ms=case when (last_heartbeat_at is null or julianday(last_heartbeat_at) <= julianday(?)) and (last_event_at is null or julianday(last_event_at) <= julianday(?)) then ? else clock_skew_ms end where id=?").run(at, at, skew, device.id);
      if (body.kind === "heartbeat") store.db.prepare("update observation_devices set last_heartbeat_at=case when last_heartbeat_at is null or julianday(last_heartbeat_at) < julianday(?) then ? else last_heartbeat_at end where id=?").run(at, at, device.id);
      else {
        store.db.prepare("update observation_devices set last_event_at=case when last_event_at is null or julianday(last_event_at) < julianday(?) then ? else last_event_at end where id=?").run(at, at, device.id);
        const time = Date.parse(at);
        const soundKind = (body.data as Row | undefined)?.sound ?? null;
        const isCry = body.kind === "sound" && soundKind === "cry";
        const cooldownMs = isCry ? CRY_RESOLVED_COOLDOWN_MS : SOUND_GROUP_GAP_MS;
        const resolvedScope = isCry && device.baby_id !== null
          ? "or c.baby_id=?"
          : isCry && device.room !== null
            ? "or c.room=?"
            : "";
        const resolvedParams = isCry && device.baby_id !== null
          ? [device.id, device.binding_version, device.baby_id, new Date(time - cooldownMs).toISOString(), new Date(time + cooldownMs).toISOString(), soundKind]
          : isCry && device.room !== null
            ? [device.id, device.binding_version, device.room, new Date(time - cooldownMs).toISOString(), new Date(time + cooldownMs).toISOString(), soundKind]
            : [device.id, device.binding_version, new Date(time - cooldownMs).toISOString(), new Date(time + cooldownMs).toISOString(), soundKind];
        const resolved = store.db.prepare(`select e.occurred_at from observation_events e
          join observation_candidate_events ce on ce.event_id=e.id
          join observation_candidates c on c.id=ce.candidate_id
          where ((e.device_id=? and e.binding_version=?) ${resolvedScope}) and e.kind='sound'
            and e.occurred_at between ? and ? and c.status in ('accepted','merged','ignored','undone')
            and json_extract(e.body,'$.data.sound') is ?`)
          .all(...resolvedParams);
        if (resolved.some(row => {
          const previous = Date.parse(String(row.occurred_at));
          return !gaps.some(gap => Date.parse(gap.from) < Math.max(previous, time) && Date.parse(gap.to) > Math.min(previous, time));
        })) return;
        const candidateId = randomUUID();
        store.db.prepare("insert into observation_candidates (id,baby_id,room,status,version) values (?,?,?,'pending',1)").run(candidateId, device.baby_id, device.room);
        store.db.prepare("insert into observation_candidate_events (candidate_id,event_id) values (?,?)").run(candidateId, id);
      }
      regroupPendingSounds(store, { id: device.id, binding_version: device.binding_version, baby_id: device.baby_id, room: device.room }, now);
    });
    return { status: 201, body: { id } };
  }
  function iphoneCredential(token: string, now: number): Row | undefined {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    return store.db.prepare(`select c.*,d.status,d.baby_id,d.room,d.binding_version as current_binding,d.heartbeat_interval_ms,d.id
      from observation_iphone_credentials c join observation_devices d on d.id=c.device_id
      where c.token_hash=? and (c.activated=1 or c.expires_at>?)`).get(tokenHash(token), now) as Row | undefined;
  }
  async function handle(req: IncomingMessage, res: ServerResponse, path: string, params: URLSearchParams, isFamily: boolean) {
    const { send, clock, loadData } = deps;
    const now = clock();
    try {
      if (["/sync/observations", "/sync/observations/iphone"].includes(path) && req.method === "POST") {
        const iphone = path.endsWith("/iphone");
        const auth = req.headers.authorization ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        if (!token) return fail(401, "缺少设备凭证。");
        const device = iphone ? iphoneCredential(token, now) : authenticateDevice(store, token);
        if (!device) {
          if (iphone) {
            if (authenticateDevice(store, token)) return fail(401, "这是通用设备凭证，请使用设备卡片里「安装配置」或「一键安装 iPhone 快捷指令」生成的配置。");
            if (/^[A-Za-z0-9_-]{43}$/.test(token) && store.db.prepare("select 1 from observation_iphone_credentials where token_hash=? and activated=0 and expires_at<=?").get(tokenHash(token), now)) {
              return fail(401, "iPhone 安装配置已过期，请在设备卡片重新生成配置。");
            }
          }
          return fail(401, "设备凭证无效。");
        }
        if (device.status !== "active") return fail(403, "设备已暂停或撤销。");
        if (device.baby_id && !profileExists(loadData(), device.baby_id)) {
          reconcileProfiles();
          return fail(403, "设备绑定的宝宝已删除，请重新绑定。");
        }
        const parsed = await deps.readJsonBody(req); if (parsed.status) return send(res, parsed.status, { error: parsed.error });
        const raw = parsed.body ?? {};
        const current = iphone ? iphoneCredential(token, clock()) : authenticateDevice(store, token);
        if (!current || current.status !== "active" || current.binding_version !== device.binding_version || (iphone && current.current_binding !== current.binding_version)) return fail(401, "设备状态或绑定已变化。");
        if (Buffer.byteLength(JSON.stringify(raw)) > 4096) return fail(413, "观察数据过大。");
        let body: Row = raw;
        if (iphone) {
          if (Object.keys(raw).some(key => !["signal", "occurredAt"].includes(key)) || (raw.signal !== undefined && (typeof raw.signal !== "string" || !/^(?:|cry|test-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(raw.signal)))) return fail(400, "观察数据无效。");
          const signal = raw.signal ?? "";
          body = { eventId: signal === "cry" ? `iphone-${Date.parse(String(raw.occurredAt))}` : signal || randomUUID(), bindingVersion: current.binding_version, kind: signal === "cry" ? "sound" : "test", occurredAt: raw.occurredAt, timeZone: current.time_zone, data: signal === "cry" ? { sound: "cry" } : {} };
        }
        if (!validInput(body)) return fail(400, "观察数据无效。");
        if (iphone) body.occurredAt = new Date(body.occurredAt).toISOString();
        if (Date.parse(body.occurredAt) > now + (iphone || body.kind === "test" ? 5000 : 0)) return fail(400, "观察时间不能晚于当前时间。");
        if (body.bindingVersion !== current.binding_version) return fail(409, "设备绑定版本已变化。");
        if (body.kind === "heartbeat" && !current.heartbeat_interval_ms) return fail(400, "设备未配置心跳。");
        const result = store.transaction(() => {
          if (iphone && !current.activated) {
            store.db.prepare("delete from observation_iphone_credentials where device_id=? and activated=1").run(current.id);
            store.db.prepare("update observation_iphone_credentials set activated=1 where token_hash=?").run(current.token_hash);
            store.db.prepare("update observation_device_status set revision=revision+1 where device_id=?").run(current.id);
          }
          if (body.kind === "test") { recordTest(current, body.eventId, now); return { status: 200, body: { testId: body.eventId } }; }
          return ingest(current, body, now, iphone);
        });
        return send(res, result.status, result.body);
      }
      if (!isFamily) return fail(401, "需要家庭密钥。");
      if (path === "/sync/observations/status" && req.method === "GET") {
        const rows = store.db.prepare(`select d.id,d.binding_version,d.status,s.revision,s.last_test_id,s.last_test_at,s.last_received_at,s.last_received_kind,
          exists(select 1 from observation_iphone_credentials c where c.device_id=d.id and c.activated=1 and c.binding_version=d.binding_version) as installed
          from observation_devices d join observation_device_status s on s.device_id=d.id order by d.rowid desc`).all() as Row[];
        return send(res, 200, { serverTime: new Date(now).toISOString(), devices: rows.map(row => ({ id: row.id, bindingVersion: row.binding_version, status: row.status, installed: Boolean(row.installed), lastTestId: row.last_test_id, lastTestAt: row.last_test_at, lastReceivedAt: row.last_received_at, lastReceivedKind: row.last_received_kind, revision: String(row.revision) })) });
      }
      reconcileProfiles();
      if (path === "/sync/observations/devices" && req.method === "GET") {
        const rows = store.db.prepare("select id from observation_devices order by rowid desc").all() as Row[];
        return send(res, 200, { devices: rows.map((row) => getDevice(store, row.id, now)) });
      }
      if (path === "/sync/observations/candidates" && req.method === "GET") {
        const babyId = params.get("babyId") ?? undefined;
        if (babyId && !profileExists(loadData(), babyId)) return fail(404, "宝宝不存在。");
        return send(res, 200, { candidates: listCandidates(store, babyId) });
      }
      const iphoneMatch = /^\/sync\/observations\/devices\/([\w-]+)\/iphone$/.exec(path);
      const credentialMatch = /^\/sync\/observations\/devices\/([\w-]+)\/credential$/.exec(path);
      const rotateMatch = /^\/sync\/observations\/devices\/([\w-]+)\/credential\/rotate$/.exec(path);
      const deviceMatch = /^\/sync\/observations\/devices\/([\w-]+)$/.exec(path);
      const resolveBatch = path === "/sync/observations/candidates/resolve-batch" && req.method === "POST";
      const resolveMatch = /^\/sync\/observations\/candidates\/([\w-]+)\/resolve$/.exec(path);
      if (credentialMatch && req.method === "GET") {
        const device = getDeviceRow(store, credentialMatch[1]!);
        if (!device) return fail(404, "设备不存在。");
        if (device.status === "revoked") return fail(409, "设备已撤销。");
        return send(res, 200, { token: decryptToken(device.token_enc, secret), bindingVersion: device.binding_version });
      }
      if (rotateMatch && req.method === "POST") {
        return send(res, 200, rotateDeviceCredential(store, rotateMatch[1]!, secret));
      }
      if (iphoneMatch && req.method === "GET") {
        const device = getDeviceRow(store, iphoneMatch[1]!);
        if (!device) return fail(404, "设备不存在。");
        if (device.status !== "active") return fail(409, "设备已暂停或撤销。");
        const row = store.db.prepare(`select token_enc,activated,expires_at from observation_iphone_credentials
          where device_id=? and binding_version=? and (activated=1 or expires_at>?)
          order by activated asc, rowid desc limit 1`).get(device.id, device.binding_version, now) as Row | undefined;
        const token = row ? decryptToken(row.token_enc, secret) : null;
        return send(res, 200, token
          ? { token, activated: Boolean(row!.activated), expiresAt: row!.activated ? null : new Date(row!.expires_at).toISOString() }
          : { token: null, activated: false, expiresAt: null });
      }
      if (deviceMatch && req.method === "DELETE") return send(res, 200, deleteDevice(store, deviceMatch[1]!));
      if (req.method === "POST" && path === "/sync/observations/cleanup") return send(res, 200, { cleared: store.purge(now) });
      if ((path === "/sync/observations/devices" && req.method === "POST") || (deviceMatch && req.method === "PATCH") || (iphoneMatch && req.method === "POST") || resolveBatch || (resolveMatch && req.method === "POST")) {
        const parsed = await deps.readJsonBody(req); if (parsed.status) return send(res, parsed.status, { error: parsed.error });
        const body = parsed.body ?? {};
        if (Buffer.byteLength(JSON.stringify(body)) > (resolveBatch ? 16384 : 8192)) return fail(413, "请求过大。");
        if (iphoneMatch) {
          const device = getDeviceRow(store, iphoneMatch[1]!);
          if (!device) return fail(404, "设备不存在。");
          if (device.status !== "active") return fail(409, "设备已暂停或撤销。");
          if (Object.keys(body).some(key => !["timeZone", "bindingVersion"].includes(key)) || typeof body.timeZone !== "string" || body.timeZone.length > 100 || !Number.isSafeInteger(body.bindingVersion)) return fail(400, "授权参数无效。");
          try { new Intl.DateTimeFormat("en", { timeZone: body.timeZone }); } catch { return fail(400, "时区无效。"); }
          if (body.bindingVersion !== device.binding_version) return fail(409, "设备绑定版本已变化。");
          const token = randomBytes(32).toString("base64url");
          const expiresAt = now + 15 * 60_000;
          store.transaction(() => {
            store.db.prepare("delete from observation_iphone_credentials where device_id=? and activated=0").run(device.id);
            store.db.prepare("insert into observation_iphone_credentials(token_hash,token_enc,device_id,binding_version,time_zone,expires_at) values(?,?,?,?,?,?)").run(tokenHash(token), encryptToken(token, secret), device.id, device.binding_version, body.timeZone as string, expiresAt);
          });
          return send(res, 200, { token, expiresAt: new Date(expiresAt).toISOString() });
        }
        if (deviceMatch) return send(res, 200, updateDevice(store, loadData(), deviceMatch[1]!, body, now, secret));
        if (resolveBatch) return send(res, 200, resolveCandidateBatch(store, loadData, deps.pushRecords, body, now));
        if (resolveMatch) return send(res, 200, resolveCandidate(store, loadData, deps.pushRecords, resolveMatch[1]!, body, now));
        return send(res, 201, createDevice(store, loadData(), body, now, secret));
      }
      return fail(404, "没有这个接口。");
    } catch (error) {
      if (error instanceof ObservationError) return send(res, error.status, { error: error.message });
      throw error;
    }
  }
  const listPending = (babyId?: string) =>
    listCandidates(store, babyId).filter((item) => item.status === "pending" && item.evidence.length > 0);
  return { handle, reset: store.reset, reconcileProfiles, purge: store.purge, listPending };
}
