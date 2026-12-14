import type { CareObservation } from "./care-types.ts";
import type { GrowthEntry } from "../types.ts";
import type { ObservationCandidate, ObservationDecision, ObservationEvidence, ResolveObservationInput } from "./observations.ts";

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

export function nearbyEntries(entries: GrowthEntry[], babyId: string, time: string, windowMinutes = 30) {
  if (!babyId || !time) return [];
  const target = Date.parse(`${time}:00Z`);
  const distance = (entry: GrowthEntry) => {
    const start = Date.parse(`${entry.capturedAt}:00Z`);
    const end = start + (entry.care?.kind === "sleep" ? entry.care.durationMinutes ?? 0 : 0) * 60_000;
    return Math.min(Math.abs(target - start), Math.abs(target - end));
  };
  return entries.filter(entry => !entry.demo && entry.babyId === babyId && entry.care && distance(entry) <= windowMinutes * 60_000)
    .sort((left, right) => distance(left) - distance(right));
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
