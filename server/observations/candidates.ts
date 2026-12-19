import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { groupSoundEvents, soundGapMs } from "../../src/domain/sound-events.ts";
import { eventLocalTime } from "../../src/domain/observation-review.ts";
import { ongoingSleep } from "../../src/domain/sleep.ts";
import type { CareObservation } from "../../src/domain/care-types.ts";
import type { GrowthEntry } from "../../src/types.ts";
import type { ObservationCandidate } from "../../src/domain/observations.ts";
import type { BotDataSnapshot } from "../bot/types.ts";
import type { BotPushFn } from "../bot/actions.ts";
import { getDevice, ObservationError, profileExists } from "./devices.ts";
import { validCalendarTime, type ObservationStore, type Row } from "./store.ts";

const fail = (status: number, message: string): never => { throw new ObservationError(status, message); };
const object = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const validSourceText = (value: unknown) => value === undefined || (typeof value === "string" && value.length <= 500);
function validateResolvedCare(care: unknown): care is CareObservation {
  if (!object(care) || !validSourceText(care.sourceText)) return false;
  if (care.kind === "sleep") {
    return care.sleepState === "awake" && Object.keys(care).every((key) => ["kind", "sleepState", "sourceText"].includes(key));
  }
  if (care.kind === "feeding") {
    if (Object.keys(care).some((key) => !["kind", "feedingMethod", "amountMl", "durationMinutes", "sourceText"].includes(key))) return false;
    if (care.feedingMethod !== undefined && !["bottle-formula", "bottle-breastmilk", "breast", "solid"].includes(care.feedingMethod)) return false;
    if (care.amountMl !== undefined && (typeof care.amountMl !== "number" || !Number.isFinite(care.amountMl) || care.amountMl < 1 || care.amountMl > 1000)) return false;
    if (care.durationMinutes !== undefined && (typeof care.durationMinutes !== "number" || !Number.isFinite(care.durationMinutes) || care.durationMinutes < 1 || care.durationMinutes > 240)) return false;
    return true;
  }
  if (care.kind === "diaper") {
    return Object.keys(care).every((key) => ["kind", "diaper", "sourceText"].includes(key))
      && ["dirty", "wet", "mixed", "changed"].includes(care.diaper);
  }
  if (care.kind === "note") {
    return Object.keys(care).every((key) => ["kind", "sourceText"].includes(key))
      && typeof care.sourceText === "string" && care.sourceText.trim().length > 0;
  }
  return false;
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (object(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

export function candidate(store: ObservationStore, id: string): ObservationCandidate | undefined {
  const row = store.db.prepare("select * from observation_candidates where id=?").get(id) as Row | undefined;
  if (!row) return undefined;
  const events = store.db.prepare(`select e.id,e.device_id,e.received_at,e.body from observation_events e
    join observation_candidate_events ce on ce.event_id=e.id where ce.candidate_id=? and e.body is not null order by julianday(e.occurred_at), e.event_id`).all(id) as Row[];
  return { id: row.id, babyId: row.baby_id, room: row.room, version: row.version, status: row.status, recordId: row.record_id,
    evidence: events.map((event) => ({ ...JSON.parse(event.body), id: event.id, deviceId: event.device_id, receivedAt: event.received_at })) };
}
export function listCandidates(store: ObservationStore, babyId?: string) {
  const rows = store.db.prepare("select id from observation_candidates order by rowid desc").all() as Row[];
  return rows.map((row) => candidate(store, row.id)!).filter((item) => !babyId || item.babyId === babyId || item.babyId === null);
}
function localTimeMs(value: string, zone: string): number | undefined {
  const local = Date.parse(`${value}:00Z`);
  const offsets = new Set<number>();
  for (const hours of [-36, -12, 0, 12, 36]) {
    const sample = local + hours * 3600000;
    offsets.add(Date.parse(`${eventLocalTime(new Date(sample).toISOString(), zone)}:00Z`) - sample);
  }
  const matches = [...offsets].map((offset) => local - offset).filter((at) => eventLocalTime(new Date(at).toISOString(), zone) === value);
  return matches.length === 1 ? matches[0] : undefined;
}
function buildCareResolution(
  store: ObservationStore,
  data: BotDataSnapshot,
  babyId: string,
  evidence: ObservationCandidate["evidence"][number],
  capturedAt: string,
  capturedMs: number,
  care: unknown,
  now: number,
): { before: GrowthEntry | null; after: GrowthEntry } {
  if (!validateResolvedCare(care)) return fail(400, "声音候选仅支持确认醒来、喂奶、换尿布、哭闹备注或关联手记。");
  if (care.kind === "sleep") {
    const duplicate = data.entries.find((entry) => entry.babyId === babyId && entry.care?.kind === "sleep" && Math.abs(Date.parse(`${entry.capturedAt}:00Z`) - Date.parse(`${capturedAt}:00Z`)) <= 5 * 60_000 && entry.care?.sleepState === care.sleepState);
    if (duplicate) return fail(409, "附近已有同类记录，请选择合并。");

    const entries = data.entries.filter((entry) => entry.babyId === babyId);
    const civilEntries = entries.map((entry) => ({ ...entry, capturedAt: `${entry.capturedAt}:00Z` }));
    const current = ongoingSleep(civilEntries, new Date(`${capturedAt}:00Z`));
    const currentSleep = entries.find((entry) => entry.id === current?.id);
    if (!currentSleep) return fail(409, "没有可结束的进行中睡眠，请改选喂奶、换尿布、哭闹备注、关联手记或忽略。");
    if (entries.some(entry => entry.care?.kind === "sleep" && entry.capturedAt > currentSleep.capturedAt)) {
      return fail(409, "这段睡眠之后已有记录，请先核对家人的手记。");
    }
    const startMs = localTimeMs(currentSleep.capturedAt, evidence.timeZone);
    if (startMs === undefined) return fail(409, "入睡时间在设备时区无效或有歧义，请关联手记。");
    const device = getDevice(store, evidence.deviceId, now);
    if (!device || device.bindingVersion !== evidence.bindingVersion) {
      return fail(409, "设备已换绑，旧信号请手动核对后关联手记。");
    }
    if (device.gaps.some(gap => Date.parse(gap.from) < capturedMs && Date.parse(gap.to) > startMs)) {
      return fail(409, "这段时间有心跳缺口，请根据实际情况手动补记或关联手记。");
    }
    const minutes = (capturedMs - startMs) / 60000;
    if (minutes <= 0 || minutes > 1440) return fail(400, "睡眠时间无效。");
    return {
      before: currentSleep,
      after: { ...currentSleep, care: { ...currentSleep.care!, sleepState: "duration", durationMinutes: minutes }, updatedAt: new Date(now).toISOString(), deviceId: "observation" },
    };
  }
  const duplicate = data.entries.find((entry) =>
    entry.babyId === babyId &&
    entry.care?.kind === care.kind &&
    Math.abs(Date.parse(`${entry.capturedAt}:00Z`) - Date.parse(`${capturedAt}:00Z`)) <= 5 * 60_000 &&
    (care.kind !== "note" || entry.care?.sourceText === care.sourceText.trim()),
  );
  if (duplicate) return fail(409, "附近已有同类记录，请选择关联手记。");
  const title = care.kind === "feeding" ? "喂奶" : care.kind === "diaper" ? "换尿布" : "哭闹记录";
  const tag = care.kind === "feeding" ? "喂奶" : care.kind === "diaper" ? "换尿布" : "日常备注";
  const trimmedSource = typeof care.sourceText === "string" && care.sourceText.trim()
    ? care.sourceText.trim()
    : `家长核对设备观察后记录${title}`;
  const createdCare: CareObservation = { ...care, sourceText: trimmedSource };
  return {
    before: null,
    after: {
      id: randomUUID(),
      babyId,
      title,
      note: care.kind === "note" ? trimmedSource : "",
      capturedAt,
      tag,
      milestone: false,
      favorite: false,
      mediaIds: [],
      care: createdCare,
      updatedAt: new Date(now).toISOString(),
      deviceId: "observation",
    },
  };
}

export function resolveCandidate(store: ObservationStore, loadData: () => BotDataSnapshot, pushRecords: BotPushFn, id: string, body: Row, now: number) {
  if (!Number.isInteger(body.version) || typeof body.operationId !== "string" || !/^[\w-]{1,128}$/.test(body.operationId) || !["accept", "adjust", "merge", "ignore", "undo"].includes(body.decision) || Object.keys(body).some((key) => !["version", "operationId", "decision", "babyId", "capturedAt", "care", "recordId", "recordUpdatedAt"].includes(key))) return fail(400, "处理请求无效。");
  const requestHash = digest({ id, body });
  return store.transaction(() => {
    const previous = store.db.prepare("select * from observation_operations where operation_id=?").get(body.operationId) as Row | undefined;
    if (previous) {
      if (previous.request_hash !== requestHash) return fail(409, "操作标识已用于其他请求。");
      return JSON.parse(previous.response);
    }
    const row = store.db.prepare("select * from observation_candidates where id=?").get(id) as Row | undefined;
    if (!row) return fail(404, "候选不存在。");
    if (row.version !== body.version) return fail(409, "候选已被处理，请刷新。");
    const data = loadData();
    let recordId: string | null = row.record_id;
    let before: GrowthEntry | null = row.before_json ? JSON.parse(row.before_json) : null;
    let after: GrowthEntry | null = row.after_json ? JSON.parse(row.after_json) : null;
    let status: string;
    let syncNow: number | null = null;
    const write = (records: Parameters<BotPushFn>[0]) => {
      const result = pushRecords(records);
      if (result.rejected.length) return fail(409, "记录已删除，请刷新。");
      syncNow = result.now;
    };
    if (body.decision === "undo") {
      if (!["accepted", "merged", "ignored"].includes(row.status)) return fail(409, "候选无法撤销。");
      if (after) {
        const current = data.entries.find((entry) => entry.id === after!.id);
        if (!isDeepStrictEqual(current, after)) return fail(409, "正式记录已被修改或删除。");
        write(before ? [{ kind: "entry", id: before.id, payload: before as unknown as Row }] : [{ kind: "entry", id: after.id, deleted: true }]);
      }
      status = "undone";
    } else {
      if (row.status !== "pending") return fail(409, "候选已被处理。");
      status = body.decision === "ignore" ? "ignored" : body.decision === "merge" ? "merged" : "accepted";
      if (body.decision !== "ignore") {
        const babyId = body.babyId ?? row.baby_id;
        if (typeof babyId !== "string" || !profileExists(data, babyId)) return fail(400, "请先选择有效的宝宝。");
        if (row.baby_id && babyId !== row.baby_id && body.decision !== "adjust") return fail(409, "请通过调整明确更换宝宝。");
        const item = candidate(store, id)!;
        const evidence = item.evidence[0];
        if (!evidence) return fail(409, "证据已过期。");
        const capturedAt = body.capturedAt ?? eventLocalTime(evidence.occurredAt, evidence.timeZone);
        if (typeof capturedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(capturedAt) || !validCalendarTime(capturedAt)) return fail(400, "请填写有效的本地时间。");
        const capturedMs = body.capturedAt === undefined ? Date.parse(evidence.occurredAt) : localTimeMs(capturedAt, evidence.timeZone);
        if (capturedMs === undefined || capturedMs > now) return fail(400, "本地时间无效、有歧义或晚于当前时间。");
        if (body.decision === "merge") {
          const target = data.entries.find((entry) => entry.id === body.recordId && entry.babyId === babyId);
          if (!target) return fail(409, "关联记录不存在或宝宝不一致。");
          if (typeof body.recordUpdatedAt !== "string" || !body.recordUpdatedAt || body.recordUpdatedAt !== target.updatedAt) return fail(409, "关联记录已变化，请刷新。");
          recordId = target.id;
          before = null; after = null;
        } else {
          const resolved = buildCareResolution(store, data, babyId, evidence, capturedAt, capturedMs, body.care, now);
          before = resolved.before;
          after = resolved.after;
          recordId = after.id;
          write([{ kind: "entry", id: after.id, payload: after as unknown as Row }]);
        }
        store.db.prepare("update observation_candidates set baby_id=? where id=?").run(babyId, id);
      }
    }
    store.db.prepare("update observation_candidates set status=?, version=version+1, record_id=?, before_json=?, after_json=? where id=?").run(status, recordId, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, id);
    const result = { candidate: candidate(store, id), syncNow };
    store.db.prepare("insert into observation_operations (operation_id,request_hash,response) values (?,?,?)").run(body.operationId, requestHash, JSON.stringify(result));
    return result;
  });
}

export function resolveCandidateBatch(
  store: ObservationStore,
  loadData: () => BotDataSnapshot,
  pushRecords: BotPushFn,
  body: Row,
  now: number,
) {
  const allowedKeys = ["operationId", "items", "decision", "babyId", "capturedAt", "care", "recordId", "recordUpdatedAt"];
  if (
    typeof body.operationId !== "string" ||
    !/^[\w-]{1,128}$/.test(body.operationId) ||
    !["accept", "adjust", "merge", "ignore"].includes(body.decision) ||
    !Array.isArray(body.items) ||
    body.items.length < 1 ||
    body.items.length > 50 ||
    Object.keys(body).some((key) => !allowedKeys.includes(key))
  ) {
    return fail(400, "批量处理请求无效。");
  }
  const seenIds = new Set<string>();
  const refs: Array<{ id: string; version: number }> = [];
  for (const item of body.items) {
    if (!object(item) || typeof item.id !== "string" || !item.id || !Number.isInteger(item.version) || seenIds.has(item.id) || Object.keys(item).some((key) => !["id", "version"].includes(key))) {
      return fail(400, "批量处理候选列表无效。");
    }
    seenIds.add(item.id);
    refs.push({ id: item.id, version: item.version });
  }
  const requestHash = digest({ batch: true, body: { ...body, items: [...refs].sort((a, b) => a.id.localeCompare(b.id)) } });
  return store.transaction(() => {
    const previous = store.db.prepare("select * from observation_operations where operation_id=?").get(body.operationId) as Row | undefined;
    if (previous) {
      if (previous.request_hash !== requestHash) return fail(409, "操作标识已用于其他请求。");
      return JSON.parse(previous.response);
    }
    const rows = refs.map((ref) => {
      const row = store.db.prepare("select * from observation_candidates where id=?").get(ref.id) as Row | undefined;
      if (!row) return fail(404, "部分候选不存在。");
      if (row.version !== ref.version) return fail(409, "部分候选已被处理，请刷新。");
      if (row.status !== "pending") return fail(409, "部分候选已被处理。");
      return row;
    });
    const data = loadData();
    let syncNow: number | null = null;
    let recordId: string | null = null;
    const write = (records: Parameters<BotPushFn>[0]) => {
      const result = pushRecords(records);
      if (result.rejected.length) return fail(409, "记录已删除，请刷新。");
      syncNow = result.now;
    };
    if (body.decision === "ignore") {
      for (const row of rows) {
        store.db.prepare("update observation_candidates set status='ignored', version=version+1, record_id=null, before_json=null, after_json=null where id=?").run(row.id);
      }
    } else {
      const inferredBaby = rows.find((row) => row.baby_id)?.baby_id ?? null;
      const babyId = body.babyId ?? inferredBaby;
      if (typeof babyId !== "string" || !profileExists(data, babyId)) return fail(400, "请先选择有效的宝宝。");
      if (rows.some((row) => row.baby_id && row.baby_id !== babyId) && body.decision !== "adjust") {
        return fail(409, "请通过调整明确更换宝宝。");
      }
      const loaded = rows.map((row) => candidate(store, row.id)!);
      if (loaded.some((item) => !item.evidence.length)) return fail(409, "部分证据已过期。");
      const ordered = [...loaded].sort((a, b) => Date.parse(a.evidence[0]!.occurredAt) - Date.parse(b.evidence[0]!.occurredAt) || a.id.localeCompare(b.id));
      const primary = ordered[0]!;
      const evidence = primary.evidence[0]!;
      const capturedAt = body.capturedAt ?? eventLocalTime(evidence.occurredAt, evidence.timeZone);
      if (typeof capturedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(capturedAt) || !validCalendarTime(capturedAt)) {
        return fail(400, "请填写有效的本地时间。");
      }
      const capturedMs = body.capturedAt === undefined ? Date.parse(evidence.occurredAt) : localTimeMs(capturedAt, evidence.timeZone);
      if (capturedMs === undefined || capturedMs > now) {
        return fail(400, "本地时间无效、有歧义或晚于当前时间。");
      }
      if (body.decision === "merge") {
        const target = data.entries.find((entry) => entry.id === body.recordId && entry.babyId === babyId);
        if (!target) return fail(409, "关联记录不存在或宝宝不一致。");
        if (typeof body.recordUpdatedAt !== "string" || !body.recordUpdatedAt || body.recordUpdatedAt !== target.updatedAt) {
          return fail(409, "关联记录已变化，请刷新。");
        }
        recordId = target.id;
        for (const item of ordered) {
          store.db.prepare("update observation_candidates set baby_id=?, status='merged', version=version+1, record_id=?, before_json=null, after_json=null where id=?").run(babyId, recordId, item.id);
        }
      } else {
        const resolved = buildCareResolution(store, data, babyId, evidence, capturedAt, capturedMs, body.care, now);
        recordId = resolved.after.id;
        write([{ kind: "entry", id: resolved.after.id, payload: resolved.after as unknown as Row }]);
        store.db.prepare("update observation_candidates set baby_id=?, status='accepted', version=version+1, record_id=?, before_json=?, after_json=? where id=?").run(
          babyId,
          recordId,
          resolved.before ? JSON.stringify(resolved.before) : null,
          JSON.stringify(resolved.after),
          primary.id,
        );
        for (const item of ordered.slice(1)) {
          store.db.prepare("update observation_candidates set baby_id=?, status='merged', version=version+1, record_id=?, before_json=null, after_json=null where id=?").run(babyId, recordId, item.id);
        }
      }
    }
    const candidates = refs.map((ref) => candidate(store, ref.id)!);
    const result = { candidates, recordId, syncNow };
    store.db.prepare("insert into observation_operations (operation_id,request_hash,response) values (?,?,?)").run(body.operationId, requestHash, JSON.stringify(result));
    return result;
  });
}

export function regroupPendingSounds(
  store: ObservationStore,
  device: { id: string; binding_version: number; baby_id: string | null; room: string | null },
  now: number,
) {
  const scopeClause = device.baby_id !== null
    ? "or (e.kind='sound' and json_extract(e.body,'$.data.sound')='cry' and c.baby_id=?)"
    : device.room !== null
      ? "or (e.kind='sound' and json_extract(e.body,'$.data.sound')='cry' and c.baby_id is null and c.room=?)"
      : "";
  const params = device.baby_id !== null
    ? [device.id, device.binding_version, device.baby_id]
    : device.room !== null
      ? [device.id, device.binding_version, device.room]
      : [device.id, device.binding_version];
  const rows = store.db.prepare(`select e.id,e.device_id,e.binding_version,e.event_id,e.kind,e.occurred_at,e.body,ce.candidate_id,c.baby_id,c.room,c.version,c.rowid as candidate_order
    from observation_events e join observation_candidate_events ce on ce.event_id=e.id
    join observation_candidates c on c.id=ce.candidate_id
    where e.kind='sound' and e.body is not null and c.status='pending'
      and ((e.device_id=? and e.binding_version=?) ${scopeClause})`).all(...params) as Row[];
  if (!rows.length) return;
  const deviceIds = [...new Set(rows.map((row) => row.device_id as string))];
  const gaps = deviceIds.flatMap((id) =>
    (getDevice(store, id, now)?.gaps ?? []).map((gap) => ({ deviceId: id, ...gap })));
  const events = rows.map((row) => ({
    ...JSON.parse(row.body),
    id: row.id,
    candidateId: row.candidate_id,
    deviceId: row.device_id,
    bindingVersion: row.binding_version,
    babyId: row.baby_id,
    room: row.room,
  }));
  const groups = groupSoundEvents(events, undefined, gaps, { crossDeviceCry: true, gapFor: soundGapMs });
  const byCandidate = new Map<string, Row[]>();
  const byEvent = new Map<string, Row>();
  for (const row of rows) {
    const members = byCandidate.get(row.candidate_id) ?? [];
    members.push(row);
    byCandidate.set(row.candidate_id, members);
    byEvent.set(row.id, row);
  }
  const available = new Set(byCandidate.keys());
  const assignments = groups.map((group) => {
    const ids = [...new Set(group.map((event) => event.candidateId as string))].filter((id) => available.has(id));
    ids.sort((a, b) => byCandidate.get(a)![0]!.candidate_order - byCandidate.get(b)![0]!.candidate_order);
    const chosen = ids[0] ?? randomUUID();
    available.delete(chosen);
    return { chosen, group, source: byEvent.get(group[0]!.id)! };
  });
  const removeLink = store.db.prepare("delete from observation_candidate_events where event_id=?");
  const addLink = store.db.prepare("insert into observation_candidate_events (candidate_id,event_id) values (?,?)");
  const changedLinks: Array<{ candidateId: string; eventId: string }> = [];
  for (const { chosen, group, source } of assignments) {
    const old = byCandidate.get(chosen);
    if (!old) store.db.prepare("insert into observation_candidates (id,baby_id,room,status,version) values (?,?,?,'pending',1)").run(chosen, source.baby_id, source.room);
    const groupIds = new Set(group.map((event) => event.id));
    if (old && (old.length !== group.length || old.some((row) => !groupIds.has(row.id)))) {
      store.db.prepare("update observation_candidates set version=version+1 where id=?").run(chosen);
    }
    for (const event of group) {
      if (event.candidateId !== chosen) {
        removeLink.run(event.id);
        changedLinks.push({ candidateId: chosen, eventId: event.id });
      }
    }
  }
  for (const link of changedLinks) addLink.run(link.candidateId, link.eventId);
  for (const id of available) store.db.prepare("delete from observation_candidates where id=?").run(id);
}
