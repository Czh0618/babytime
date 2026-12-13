import type { GrowthEntry } from "../types.ts";
import { summarizeTemperature } from "./care-records.ts";
import { localDate } from "./date.ts";
import { formatMinutes } from "./sleep.ts";
import { aggregateByDay } from "./stats.ts";

export type CareReportPeriod = "day" | "week" | "month";

export interface CareReportMetric {
  label: string;
  value: string;
  detail?: string;
}

export interface CareReport {
  period: CareReportPeriod;
  title: string;
  babyName: string;
  from: string;
  to: string;
  generatedAt: string;
  recordedDays: number;
  totalDays: number;
  metrics: CareReportMetric[];
  highlights: string[];
  footnote: string;
}

export interface CareReportRequest {
  period: CareReportPeriod;
  offset: 0 | -1;
}

const REPORT_TITLES: Record<CareReportPeriod, string> = {
  day: "照护日报",
  week: "照护周报",
  month: "照护月报",
};

function reportRange(period: CareReportPeriod, offset: 0 | -1, now: Date) {
  const fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
  const toDate = new Date(fromDate);
  if (period === "day") {
    fromDate.setDate(fromDate.getDate() + offset);
    toDate.setDate(toDate.getDate() + offset);
  } else if (period === "week") {
    fromDate.setDate(fromDate.getDate() - (fromDate.getDay() + 6) % 7 + offset * 7);
    if (offset === -1) toDate.setTime(new Date(fromDate.getFullYear(), fromDate.getMonth(), fromDate.getDate() + 6, 12).getTime());
  } else {
    fromDate.setDate(1);
    fromDate.setMonth(fromDate.getMonth() + offset);
    if (offset === -1) toDate.setTime(new Date(now.getFullYear(), now.getMonth(), 0, 12).getTime());
  }
  const from = localDate(fromDate);
  const to = localDate(toDate);
  const dayNumber = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
  return { from, to, totalDays: dayNumber(toDate) - dayNumber(fromDate) + 1 };
}

export function buildCareReport(
  entries: GrowthEntry[],
  options: {
    period: CareReportPeriod;
    offset?: 0 | -1;
    babyName?: string;
    now?: Date;
  },
): CareReport {
  const { period, offset = 0, babyName = "宝宝", now = new Date() } = options;
  const { from, to, totalDays } = reportRange(period, offset, now);
  return buildReportRange(entries, { period, babyName, now, from, to, totalDays });
}

function buildReportRange(
  entries: GrowthEntry[],
  options: { period: CareReportPeriod; babyName: string; now: Date; from: string; to: string; totalDays: number },
): CareReport {
  const { period, babyName, now, from, to, totalDays } = options;
  const visible = entries.filter((entry) => {
    const capturedMs = Date.parse(entry.capturedAt);
    if (!Number.isFinite(capturedMs) || capturedMs > now.getTime()) return false;
    const duration = entry.care?.kind === "sleep" ? entry.care.durationMinutes : undefined;
    return !duration || capturedMs + duration * 60_000 <= now.getTime();
  });
  const days = aggregateByDay(visible, totalDays, to);
  const totals = days.reduce((sum, day) => ({
    feedingCount: sum.feedingCount + day.feedingCount,
    intakeMl: sum.intakeMl + day.intakeMl,
    pumpedMl: sum.pumpedMl + day.pumpedMl,
    sleepMinutes: sum.sleepMinutes + day.sleepMinutes,
    diaperCount: sum.diaperCount + day.diaperCount,
  }), { feedingCount: 0, intakeMl: 0, pumpedMl: 0, sleepMinutes: 0, diaperCount: 0 });
  const recordedDays = days.filter((day) => day.hasData).length;
  const highlights: string[] = [];
  if (totals.pumpedMl) highlights.push(`已记吸出奶量 ${Number(totals.pumpedMl.toFixed(1))} ml，未计入奶量摄入`);
  const temperature = period === "day" ? summarizeTemperature(visible, to) : null;
  if (temperature) highlights.push(`最高体温 ${temperature.maxC}℃`);
  const periodEntries = visible.filter((entry) => entry.capturedAt.slice(0, 10) >= from && entry.capturedAt.slice(0, 10) <= to);
  const healthCounts = ([
    ["temperature", "体温记录"],
    ["medicine", "用药记录"],
    ["vaccination", "接种记录"],
    ["measurement", "生长测量"],
  ] as const).map(([kind, label]) => {
    const count = periodEntries.filter((entry) => entry.care?.kind === kind).length;
    return count ? `${label} ${count} 次` : "";
  }).filter(Boolean);
  if (healthCounts.length) highlights.push(healthCounts.join(" · "));
  if (!recordedDays) highlights.push("这个周期暂无照护记录。");
  return {
    period,
    title: REPORT_TITLES[period],
    babyName: babyName || "宝宝",
    from,
    to,
    generatedAt: now.toISOString(),
    recordedDays,
    totalDays,
    metrics: [
      { label: "喂养记录", value: totals.feedingCount ? `${totals.feedingCount} 次` : "暂无记录", detail: "含喂奶、辅食与吸奶" },
      { label: "已记奶量", value: totals.intakeMl ? `${Number(totals.intakeMl.toFixed(1))} ml` : "暂无记录", detail: "仅计已填写奶量，不含吸出量" },
      { label: "已结束睡眠", value: totals.sleepMinutes ? formatMinutes(totals.sleepMinutes) : "暂无记录", detail: "跨日时长按自然日分摊" },
      { label: "换尿布", value: totals.diaperCount ? `${totals.diaperCount} 次` : "暂无记录" },
    ],
    highlights,
    footnote: "仅汇总已记录数据，未记录不代表未发生；睡眠只统计已结束记录，不作医疗判断。",
  };
}

export function refreshReport(report: CareReport, entries: GrowthEntry[], now = new Date()): CareReport {
  const { period, babyName, from, to, totalDays } = report;
  return buildReportRange(entries, { period, babyName, from, to, totalDays, now });
}

export function reportSnapshotsDiffer(original: CareReport, current: CareReport): boolean {
  return JSON.stringify([original.recordedDays, original.metrics, original.highlights]) !==
    JSON.stringify([current.recordedDays, current.metrics, current.highlights]);
}

export function reportChanged(report: CareReport, entries: GrowthEntry[], now = new Date()): boolean {
  return reportSnapshotsDiffer(report, refreshReport(report, entries, now));
}

export function parseCareReportRequest(text: string): CareReportRequest | null {
  const cleanText = text.trim().replace(/\s+/g, "").replace(/[。！!？?]+$/, "");
  const match = /^(?:请)?(?:帮我|给我|为我)?(?:生成|查看|看看|看下|看一下|来一份|出一份)?(?:一份)?((?:(?:今日|今天|昨日|昨天)的?)?日报|(?:(?:本周|这周|上周)的?)?周报|(?:(?:本月|这个月|上月|上个月)的?)?月报)(?:卡片)?$/.exec(cleanText);
  if (!match) return null;
  const request = match[1]!;
  const period = request.endsWith("日报") ? "day" : request.endsWith("周报") ? "week" : "month";
  return { period, offset: /^(?:昨日|昨天|上周|上月|上个月)/.test(request) ? -1 : 0 };
}

export function careReportText(report: CareReport): string {
  const range = report.from === report.to ? report.from : `${report.from} 至 ${report.to}`;
  return [
    `${report.babyName} · ${report.title}`,
    `${range} · 记录覆盖 ${report.recordedDays}/${report.totalDays} 天`,
    ...report.metrics.map((metric) => `${metric.label}：${metric.value}`),
    ...report.highlights,
    report.footnote,
  ].join("\n");
}
