import type { CareObservation } from "./care-types.ts";
import type { GrowthEntry } from "../types.ts";
import { milkFeeds, nextFeedingReference } from "./feeding.ts";
import type {
  ObservationCandidate, ObservationDecision, ObservationEvidence,
  ResolveObservationBatchInput, ResolveObservationInput,
} from "./observations.ts";
import { ongoingSleep } from "./sleep.ts";
import { CRY_SETTLE_GRACE_MS } from "./sound-events.ts";

export interface ObservationSummary {
  startAt: string;
  endAt: string;
  startMs: number;
  endMs: number;
  lastReceivedMs: number;
  durationMinutes: number;
  signalCount: number;
  sound: "cry" | "other";
  deviceIds: string[];
  label: string;
  spanText: string;
  detailText: string;
  summaryText: string;
}

export interface ObservationSuggestion {
  mode: "sleep" | "feeding" | "diaper" | "note";
  notePreset?: string;
  noteText?: string;
  reason: string;
}

export function eventLocalTime(at: string, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(at));
  const part = (name: string) => parts.find(item => item.type === name)!.value;
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

export function observationTime(event: ObservationEvidence) {
  return eventLocalTime(event.occurredAt, event.timeZone);
}

function orderedEvidence(item: ObservationCandidate): ObservationEvidence[] {
  return [...item.evidence].sort((left, right) =>
    Date.parse(left.occurredAt) - Date.parse(right.occurredAt) ||
    left.deviceId.localeCompare(right.deviceId) ||
    left.eventId.localeCompare(right.eventId));
}

export function summarizeObservation(item: ObservationCandidate): ObservationSummary | null {
  const events = orderedEvidence(item);
  if (!events.length) return null;
  const first = events[0]!;
  const last = events[events.length - 1]!;
  const startAt = eventLocalTime(first.occurredAt, first.timeZone);
  const endAt = eventLocalTime(last.occurredAt, last.timeZone);
  const startMs = Date.parse(first.occurredAt);
  const endMs = Date.parse(last.occurredAt);
  const lastReceivedMs = events.reduce((max, event) => {
    const at = Date.parse(event.receivedAt || event.occurredAt);
    return Number.isFinite(at) ? Math.max(max, at) : max;
  }, Number.isFinite(endMs) ? endMs : 0);
  const durationMinutes = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
    ? Math.max(1, Math.round((endMs - startMs) / 60_000))
    : 0;
  const sound = events.some(event => event.data?.sound === "cry") ? "cry" : "other";
  const deviceIds = [...new Set(events.map(event => event.deviceId))];
  const sameTime = startAt === endAt;
  const sameDay = startAt.slice(0, 10) === endAt.slice(0, 10);
  const spanText = sameTime
    ? startAt.slice(11, 16)
    : sameDay
      ? `${startAt.slice(11, 16)}–${endAt.slice(11, 16)}`
      : `${startAt.slice(5).replace("T", " ")}–${endAt.slice(5).replace("T", " ")}`;
  const label = sameTime
    ? startAt.replace("T", " ")
    : sameDay
      ? `${startAt.replace("T", " ")}–${endAt.slice(11, 16)}`
      : `${startAt.replace("T", " ")}–${endAt.replace("T", " ")}`;
  const soundLabel = sound === "cry" ? "疑似哭声" : "环境声响";
  const countText = events.length > 1
    ? `${events.length} 次${sound === "cry" ? "断续哭声" : "连续信号"}`
    : "1 次短暂信号";
  const durationText = events.length > 1 && durationMinutes > 0 ? ` · 约 ${durationMinutes} 分钟` : "";
  const detailText = `${countText}${durationText}`;
  const summaryText = events.length > 1
    ? `${spanText} ${soundLabel}（${events.length} 次${durationMinutes > 0 ? `，约 ${durationMinutes} 分钟` : ""}）`
    : `${spanText} ${soundLabel}`;
  return {
    startAt, endAt, startMs, endMs, lastReceivedMs, durationMinutes,
    signalCount: events.length, sound, deviceIds, label, spanText, detailText, summaryText,
  };
}

export function isObservationSettling(
  item: ObservationCandidate,
  nowMs: number,
  graceMs = CRY_SETTLE_GRACE_MS,
): boolean {
  if (item.status !== "pending") return false;
  const summary = summarizeObservation(item);
  if (!summary || summary.sound !== "cry") return false;
  const age = nowMs - summary.lastReceivedMs;
  return age >= -60_000 && age < graceMs;
}

export function nearbyEntriesInRange(
  entries: GrowthEntry[],
  babyId: string,
  startTime: string,
  endTime = startTime,
  windowMinutes = 30,
) {
  if (!babyId || !startTime) return [];
  const rangeStart = Date.parse(`${startTime}:00Z`);
  const rangeEnd = Math.max(rangeStart, Date.parse(`${endTime}:00Z`));
  const distance = (entry: GrowthEntry) => {
    const start = Date.parse(`${entry.capturedAt}:00Z`);
    const end = start + (entry.care?.kind === "sleep" ? entry.care.durationMinutes ?? 0 : 0) * 60_000;
    if (start <= rangeEnd && end >= rangeStart) return 0;
    return Math.min(
      Math.abs(rangeStart - start), Math.abs(rangeStart - end),
      Math.abs(rangeEnd - start), Math.abs(rangeEnd - end),
    );
  };
  return entries.filter(entry => !entry.demo && entry.babyId === babyId && entry.care && distance(entry) <= windowMinutes * 60_000)
    .sort((left, right) => distance(left) - distance(right));
}

export function nearbyEntries(entries: GrowthEntry[], babyId: string, time: string, windowMinutes = 30) {
  return nearbyEntriesInRange(entries, babyId, time, time, windowMinutes);
}

export function suggestObservationReason(
  entries: GrowthEntry[],
  babyId: string,
  item: ObservationCandidate,
): ObservationSuggestion {
  const summary = summarizeObservation(item);
  if (!summary) {
    return { mode: "note", notePreset: "哭闹安抚", noteText: "哭闹安抚", reason: "暂无足够信号信息" };
  }
  const suffix = summary.signalCount > 1
    ? `（${summary.spanText}，${summary.signalCount} 次${summary.durationMinutes > 0 ? `，约 ${summary.durationMinutes} 分钟` : ""}）`
    : "";
  const presetNote = (preset: string) => `${preset}${suffix}`;
  if (babyId) {
    const at = new Date(`${summary.startAt}:00Z`);
    const civilEntries = entries
      .filter(entry => !entry.demo && entry.babyId === babyId)
      .map(entry => ({ ...entry, capturedAt: `${entry.capturedAt}:00Z` }));
    if (ongoingSleep(civilEntries, at)) {
      return { mode: "sleep", reason: "此时有进行中的睡眠，可能已醒来" };
    }
    const feeds = milkFeeds(civilEntries, at);
    const lastFeed = feeds.at(-1);
    const elapsedMin = lastFeed ? Math.round((at.getTime() - Date.parse(lastFeed.capturedAt)) / 60_000) : undefined;
    const feedRef = nextFeedingReference(civilEntries, at);
    if (feedRef?.passed) {
      return {
        mode: "feeding",
        reason: elapsedMin !== undefined
          ? `已过近期参考喂奶窗口（距上次喂奶约 ${elapsedMin} 分钟）`
          : "已过近期参考喂奶窗口",
      };
    }
    if (elapsedMin !== undefined && elapsedMin >= 0 && elapsedMin < 60 && summary.sound === "cry") {
      return {
        mode: "note",
        notePreset: "闹觉",
        noteText: presetNote("闹觉"),
        reason: `刚喂奶 ${elapsedMin} 分钟，更可能是闹觉、拍嗝或求抱抱`,
      };
    }
    if (elapsedMin !== undefined && elapsedMin >= 150 && elapsedMin <= 360) {
      return { mode: "feeding", reason: `距上次喂奶已约 ${elapsedMin} 分钟` };
    }
  }
  if (summary.sound === "cry") {
    return {
      mode: "note",
      notePreset: "闹觉",
      noteText: presetNote("闹觉"),
      reason: "未命中睡眠或喂奶窗口，暂按闹觉预选，可随时改选",
    };
  }
  return {
    mode: "note",
    notePreset: "哭闹安抚",
    noteText: presetNote("哭闹安抚"),
    reason: "环境声响，可按需记录备注或直接忽略",
  };
}

export function formatObservationNote(preset: string, summary?: Pick<ObservationSummary, "spanText" | "signalCount" | "durationMinutes"> | null): string {
  if (!summary || summary.signalCount <= 1) return preset;
  const duration = summary.durationMinutes > 0 ? `，约 ${summary.durationMinutes} 分钟` : "";
  return `${preset}（${summary.spanText}，${summary.signalCount} 次${duration}）`;
}

export function summarizeObservationBatch(items: readonly ObservationCandidate[]): ObservationSummary | null {
  const evidence = items.flatMap(item => item.evidence);
  if (!evidence.length) return null;
  const first = items[0]!;
  return summarizeObservation({ ...first, evidence });
}

export function batchReviewRequest(
  items: readonly ObservationCandidate[],
  decision: Exclude<ObservationDecision, "undo">,
  babyId: string,
  time: string,
  operationId: string,
  entry?: GrowthEntry,
  care?: CareObservation,
): ResolveObservationBatchInput {
  if (!items.length) throw new Error("请至少选择一段待核对观察。");
  const refs = items.map(item => ({ id: item.id, version: item.version }));
  const base = { operationId, items: refs, decision };
  if (decision === "ignore") return base;
  if (!babyId) throw new Error("请先选择宝宝。");
  if (decision === "merge") {
    if (!entry?.updatedAt || entry.babyId !== babyId || items.some(item => item.babyId && item.babyId !== babyId)) {
      throw new Error("请选择同一宝宝已同步的手记。");
    }
    return { ...base, babyId, recordId: entry.id, recordUpdatedAt: entry.updatedAt };
  }
  const combined = summarizeObservationBatch(items);
  if (!combined || !time) throw new Error("请补全发生时间。");
  const adjusted = time !== combined.startAt || items.some(item => item.babyId && item.babyId !== babyId);
  return {
    ...base,
    decision: adjusted ? "adjust" : "accept",
    babyId,
    capturedAt: time,
    care: care ?? { kind: "note", sourceText: formatObservationNote("闹觉", combined) },
  };
}

export function reviewRequest(
  item: ObservationCandidate, decision: ObservationDecision, babyId: string, time: string,
  operationId: string, entry?: GrowthEntry, care?: CareObservation,
): ResolveObservationInput {
  const base = { operationId, version: item.version, decision };
  if (decision === "ignore" || decision === "undo") return base;
  if (!babyId) throw new Error("请先选择宝宝。");
  if (decision === "merge") {
    if (!entry?.updatedAt || entry.babyId !== babyId || (item.babyId && item.babyId !== babyId)) {
      throw new Error("请选择同一宝宝已同步的手记。");
    }
    return { ...base, babyId, recordId: entry.id, recordUpdatedAt: entry.updatedAt };
  }
  if (!item.evidence.length || !time) throw new Error("请补全发生时间。");
  const adjusted = time !== observationTime(item.evidence[0]!) || (item.babyId && babyId !== item.babyId);
  return {
    ...base, decision: adjusted ? "adjust" : "accept", babyId, capturedAt: time,
    care: care ?? { kind: "sleep", sleepState: "awake", sourceText: "家长核对设备观察后确认醒来" },
  };
}
