import { MAX_ENTRY_MEDIA } from "../types.ts";
import { ageOn } from "./age.ts";
import { localDate } from "./date.ts";

export function captureTime(exif?: Date, lastModified?: number, now = new Date()): Date {
  if (exif && Number.isFinite(exif.getTime())) return exif;
  return lastModified && Number.isFinite(lastModified) ? new Date(lastModified) : now;
}

/** 输入不变，按本地自然日和时间排序；缺失时间统一使用本批次 now。 */
export function groupPhotos<T extends { capturedAt?: string }>(photos: T[], now = new Date()): T[][] {
  const time = (item: T) => Number.isFinite(Date.parse(item.capturedAt ?? "")) ? new Date(item.capturedAt!) : now;
  const sorted = [...photos].sort((a, b) => time(a).getTime() - time(b).getTime());
  const groups: T[][] = [];
  for (const item of sorted) {
    const last = groups.at(-1);
    if (!last || last.length >= MAX_ENTRY_MEDIA || localDate(time(last[0]!)) !== localDate(time(item))) groups.push([item]);
    else last.push(item);
  }
  return groups;
}

export function photoEntryTitle(birthDate: string, capturedAt: string): string {
  const date = new Date(capturedAt);
  const age = ageOn(birthDate, localDate(date));
  return `${date.getMonth() + 1}月${date.getDate()}日 · ${age.valid ? `${age.months}个月${age.days}天` : "成长记录"}`;
}
