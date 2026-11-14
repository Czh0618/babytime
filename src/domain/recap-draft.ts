import type { GrowthEntry, RecapDraft, MediaAsset } from "../types.ts";
import { localDate } from "./date.ts";
import { dateRange } from "./stats.ts";

/**
 * 月度回顾草稿：按收藏与里程碑预选上个月的素材。
 * 只生成草稿，家长点确认后才会保存成回顾。
 */

export function previousMonthRange(today = localDate()): {
  from: string;
  to: string;
  month: number;
  year: number;
} {
  const [year, month] = today.split("-").map(Number);
  const target = new Date(year!, month! - 2, 1);
  const from = localDate(target);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0);
  return {
    from,
    to: localDate(lastDay),
    month: target.getMonth() + 1,
    year: target.getFullYear(),
  };
}

export function suggestMonthlyRecap(
  entries: GrowthEntry[],
  today = localDate(),
  media: MediaAsset[] = [],
): RecapDraft | null {
  const range = previousMonthRange(today);
  const inRange = entries.filter(
    (entry) =>
      entry.capturedAt.slice(0, 10) >= range.from &&
      entry.capturedAt.slice(0, 10) <= range.to,
  );
  if (!inRange.length) return null;

  const picked = inRange.filter(entry => entry.favorite || entry.milestone);
  const photos = new Set(media.filter(item => item.kind === "image").map(item => item.id));
  const pool = (picked.length ? (picked.length >= 3 ? picked : [...picked, ...inRange.filter(entry => !picked.includes(entry) && entry.mediaIds?.length)]) : inRange.filter(entry => entry.mediaIds?.some(id => photos.has(id))))
    .sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
  if (!pool.length) return null;
  const limit = 12;
  const selected = picked.length || pool.length <= limit ? pool.slice(0, limit) : Array.from({length: limit}, (_, i) =>
    pool[Math.round(i * (pool.length - 1) / (limit - 1))]!);
  const entryIds = selected.map(entry => entry.id);
  const measurements: NonNullable<RecapDraft["measurements"]> = {};
  const newest = [...inRange].sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
  for (const key of ["heightCm", "weightKg"] as const) {
    const value = newest.find(entry => entry.care?.kind === "measurement" && entry.care[key] !== undefined)?.care?.[key];
    if (value !== undefined) measurements[key] = value;
  }

  return {
    title: `${range.month} 月的小日子`,
    entryIds,
    dateFrom: range.from,
    dateTo: range.to,
    ...(Object.keys(measurements).length ? { measurements } : {}),
  };
}

/** 今天的记录按天聚合用的日期列表，供交接摘要复用。 */
export function todayRange(today = localDate()): string[] {
  return dateRange(1, today);
}

export function recapMeasurementText(measurements?: RecapDraft["measurements"]): string {
  return [measurements?.heightCm !== undefined ? `身高 ${measurements.heightCm} cm` : "",
    measurements?.weightKg !== undefined ? `体重 ${measurements.weightKg} kg` : ""].filter(Boolean).join(" · ");
}

export function validRecapMeasurements(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  return ["heightCm", "weightKg"].every(key => m[key] === undefined || typeof m[key] === "number" && Number.isFinite(m[key]) && m[key] > 0);
}
