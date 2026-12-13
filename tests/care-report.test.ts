import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCareReport, careReportText, parseCareReportRequest } from "../src/domain/care-report.ts";
import * as reports from "../src/domain/care-report.ts";
import type { CareObservation } from "../src/domain/care-types.ts";
import type { GrowthEntry } from "../src/types.ts";

function entry(capturedAt: string, care: CareObservation): GrowthEntry {
  return { id: capturedAt, title: "私密标题", note: "私密备注", capturedAt, tag: "照护", favorite: false, milestone: false, care };
}

test("报告指令只识别明确的完整短句，区分本期和上期", () => {
  for (const text of ["日报", "今日日报", "今天的日报", "请帮我生成一份日报卡片。"])
    assert.deepEqual(parseCareReportRequest(text), { period: "day", offset: 0 });
  for (const text of ["昨日日报", "昨天日报", "帮我查看昨天的日报"])
    assert.deepEqual(parseCareReportRequest(text), { period: "day", offset: -1 });
  for (const text of ["周报", "本周周报", "给我本周的周报", "请查看这周周报"])
    assert.deepEqual(parseCareReportRequest(text), { period: "week", offset: 0 });
  assert.deepEqual(parseCareReportRequest("生成上周周报"), { period: "week", offset: -1 });
  for (const text of ["月报", "本月月报", "帮我生成这个月的月报"])
    assert.deepEqual(parseCareReportRequest(text), { period: "month", offset: 0 });
  for (const text of ["上月月报", "请给我上个月的月报"])
    assert.deepEqual(parseCareReportRequest(text), { period: "month", offset: -1 });
  for (const text of ["怎么写周报", "周报是什么", "帮我生成本月月报，再改奶量", "月报里面有体温吗", "我今天写了周报"])
    assert.equal(parseCareReportRequest(text), null);
});

test("报告按周一自然周截到今天，并正确处理跨年上一周", () => {
  const now = new Date(2027, 0, 1, 12);
  const current = buildCareReport([], { period: "week", now });
  assert.deepEqual([current.from, current.to, current.totalDays], ["2026-12-28", "2027-01-01", 5]);
  const previous = buildCareReport([], { period: "week", offset: -1, now });
  assert.deepEqual([previous.from, previous.to, previous.totalDays], ["2026-12-21", "2026-12-27", 7]);
  const sunday = buildCareReport([], { period: "week", now: new Date(2027, 0, 3, 12) });
  assert.deepEqual([sunday.from, sunday.to, sunday.totalDays], ["2026-12-28", "2027-01-03", 7]);
});

test("报告按自然月统计，覆盖闰日、短月与跨年上月", () => {
  for (const [now, expected] of [
    [new Date(2028, 2, 1, 12), ["2028-02-01", "2028-02-29", 29]],
    [new Date(2027, 2, 1, 12), ["2027-02-01", "2027-02-28", 28]],
    [new Date(2027, 0, 1, 12), ["2026-12-01", "2026-12-31", 31]],
  ] as const) {
    const report = buildCareReport([], { period: "month", offset: -1, now });
    assert.deepEqual([report.from, report.to, report.totalDays], expected);
  }
  const current = buildCareReport([], { period: "month", now: new Date(2026, 11, 3, 12) });
  assert.deepEqual([current.from, current.to, current.totalDays], ["2026-12-01", "2026-12-03", 3]);
  const yesterday = buildCareReport([], { period: "day", offset: -1, now: new Date(2027, 0, 1, 12) });
  assert.deepEqual([yesterday.from, yesterday.to, yesterday.totalDays], ["2026-12-31", "2026-12-31", 1]);
});

test("累计照护指标保留缺记录语义，吸出量单列且不泄漏医疗明细或原话", () => {
  const entries = [
    entry("2026-11-23T08:00", { kind: "feeding", amountMl: 90, sourceText: "私密原话" }),
    entry("2026-11-23T09:00", { kind: "feeding", amountMl: 50, feedingMethod: "pump", sourceText: "私密原话" }),
    entry("2026-11-25T08:00", { kind: "feeding", feedingMethod: "breast", sourceText: "私密原话" }),
    entry("2026-11-25T10:00", { kind: "diaper", diaper: "wet", sourceText: "私密原话" }),
    entry("2026-11-25T11:00", { kind: "medicine", medicineName: "私密药名", dose: "2.5 ml", sourceText: "私密原话" }),
    entry("2026-11-26T10:00", { kind: "temperature", temperatureC: 38.2, sourceText: "私密原话" }),
    entry("2026-11-26T11:00", { kind: "measurement", weightKg: 8.7, sourceText: "私密原话" }),
  ];
  const report = buildCareReport(entries, { period: "week", offset: -1, babyName: "小满", now: new Date(2026, 10, 30, 9) });
  assert.equal(report.recordedDays, 3);
  assert.equal(report.totalDays, 7);
  assert.deepEqual(report.metrics.map((metric) => metric.value), ["3 次", "90 ml", "暂无记录", "1 次"]);
  assert.match(report.highlights.join("\n"), /吸出奶量 50 ml/);
  assert.match(report.highlights.join("\n"), /用药记录 1 次/);
  assert.match(report.highlights.join("\n"), /体温记录 1 次/);
  assert.match(report.highlights.join("\n"), /生长测量 1 次/);
  assert.doesNotMatch(JSON.stringify(report), /私密|2\.5|38\.2|8\.7/);
  assert.match(careReportText(report), /小满 · 照护周报/);
  assert.match(careReportText(report), /记录覆盖 3\/7 天/);
  assert.doesNotMatch(careReportText(report), /日均/);
});

test("跨月两侧的完整睡眠配对都参与自然日分摊", () => {
  const entries = [
    entry("2027-01-31T23:00", { kind: "sleep", sleepState: "asleep", sourceText: "睡" }),
    entry("2027-02-01T01:00", { kind: "sleep", sleepState: "awake", sourceText: "醒" }),
    entry("2027-02-28T23:00", { kind: "sleep", sleepState: "asleep", sourceText: "睡" }),
    entry("2027-03-01T01:00", { kind: "sleep", sleepState: "awake", sourceText: "醒" }),
  ];
  const report = buildCareReport(entries, { period: "month", offset: -1, now: new Date(2027, 2, 1, 9) });
  assert.equal(report.metrics[2]!.value, "2 小时");
  assert.equal(report.recordedDays, 2);
  const snapshot = JSON.stringify(entries);
  buildCareReport(entries, { period: "week", now: new Date(2027, 2, 1, 9) });
  assert.equal(JSON.stringify(entries), snapshot);
});

test("日报快照保留当日已记录最高体温，排除未来测量，周月报仍只显示次数", () => {
  const entries = [
    entry("2026-11-30T09:00", { kind: "temperature", temperatureC: 38.8, sourceText: "测温" }),
    entry("2026-12-01T08:00", { kind: "temperature", temperatureC: 37.1, sourceText: "测温" }),
    entry("2026-12-01T11:00", { kind: "temperature", temperatureC: 37.8, sourceText: "测温" }),
    entry("2026-12-01T14:00", { kind: "temperature", temperatureC: 40.2, sourceText: "测温" }),
  ];
  const now = new Date(2026, 11, 1, 12);
  const daily = buildCareReport(entries, { period: "day", now });
  assert.ok(daily.highlights.includes("最高体温 37.8℃"));
  assert.match(careReportText(daily), /最高体温 37\.8℃/);
  assert.match(daily.highlights.join("\n"), /体温记录 2 次/);
  assert.doesNotMatch(careReportText(daily), /38\.8|40\.2/);
  const yesterday = buildCareReport(entries, { period: "day", offset: -1, now });
  assert.ok(yesterday.highlights.includes("最高体温 38.8℃"));
  for (const period of ["week", "month"] as const) {
    const report = buildCareReport(entries, { period, now });
    assert.match(report.highlights.join("\n"), /体温记录/);
    assert.doesNotMatch(JSON.stringify(report), /最高体温|37\.8|38\.8|40\.2/);
  }
});

test("当前报告排除未来记录、未完成配对和结束时间仍在未来的时长睡眠", () => {
  const entries = [
    entry("2026-12-01T10:00", { kind: "sleep", sleepState: "asleep", sourceText: "睡" }),
    entry("2026-12-01T13:00", { kind: "sleep", sleepState: "awake", sourceText: "醒" }),
    entry("2026-12-01T11:00", { kind: "sleep", durationMinutes: 180, sourceText: "睡" }),
    entry("2026-12-01T14:00", { kind: "feeding", amountMl: 120, sourceText: "喝" }),
    entry("2026-12-02T08:00", { kind: "diaper", diaper: "wet", sourceText: "换" }),
  ];
  const report = buildCareReport(entries, { period: "day", now: new Date(2026, 11, 1, 12) });
  assert.equal(report.recordedDays, 1);
  assert.deepEqual(report.metrics.map((metric) => metric.value), ["暂无记录", "暂无记录", "暂无记录", "暂无记录"]);
});

test("空报告明确暂无记录，亲喂未填奶量不产生零摄入结论", () => {
  const now = new Date(2026, 11, 1, 12);
  const empty = buildCareReport([], { period: "month", offset: -1, now });
  assert.equal(empty.recordedDays, 0);
  assert.ok(empty.metrics.every((metric) => metric.value === "暂无记录"));
  assert.match(empty.highlights.join(""), /暂无照护记录/);
  assert.match(empty.footnote, /未记录不代表未发生/);
  const breast = buildCareReport([
    entry("2026-12-01T08:00", { kind: "feeding", feedingMethod: "breast", feedingMinutes: 20, sourceText: "亲喂" }),
  ], { period: "day", now });
  assert.equal(breast.metrics[0]!.value, "1 次");
  assert.equal(breast.metrics[1]!.value, "暂无记录");
});

test("报告的睡眠去重，喂养次数仍包含辅食和吸奶", () => {
  const entries = [
    entry("2026-12-01T01:00", { kind: "sleep", durationMinutes: 60, sourceText: "睡" }),
    entry("2026-12-01T01:05", { kind: "sleep", durationMinutes: 60, sourceText: "睡" }),
    entry("2026-12-01T09:00", { kind: "feeding", feedingMethod: "solid", sourceText: "辅食" }),
    entry("2026-12-01T10:00", { kind: "feeding", feedingMethod: "pump", sourceText: "吸奶" }),
  ];
  const report = buildCareReport(entries, { period: "day", now: new Date(2026, 11, 1, 12) });
  assert.equal(report.metrics[0]!.value, "2 次");
  assert.equal(report.metrics[2]!.value, "1 小时 5 分");
});

test("补录后按原周期刷新，旧快照不变，生成时刻本身不算变更", () => {
  assert.equal(typeof reports.refreshReport, "function");
  assert.equal(typeof reports.reportChanged, "function");
  const initial = [entry("2026-12-12T20:00", { kind: "feeding", amountMl: 90, sourceText: "奶" })];
  const original = buildCareReport(initial, { period: "week", babyName: "宝宝甲", now: new Date(2026, 11, 12, 21, 1) });
  const saved = structuredClone(original);
  const later = new Date(2026, 11, 14, 9);
  assert.equal(reports.reportChanged(original, initial, later), false);
  const entries = [...initial, entry("2026-12-12T20:30", { kind: "feeding", amountMl: 80, sourceText: "奶" }), entry("2026-12-13T09:00", { kind: "feeding", amountMl: 50, sourceText: "奶" })];
  assert.equal(reports.reportChanged(original, entries, later), true);
  const refreshed = reports.refreshReport(original, entries, later);
  assert.deepEqual([refreshed.from, refreshed.to, refreshed.totalDays], ["2026-12-07", "2026-12-12", 6]);
  assert.equal(refreshed.metrics[1]!.value, "170 ml");
  assert.equal(refreshed.generatedAt, later.toISOString());
  assert.deepEqual(original, saved);
  assert.equal(reports.reportChanged(refreshed, entries, later), false);
});

test("刷新按原范围纳入边界外配对的跨日睡眠", () => {
  assert.equal(typeof reports.refreshReport, "function");
  const original = buildCareReport([], { period: "day", now: new Date(2026, 11, 12, 21, 1) });
  const entries = [
    entry("2026-12-11T22:10", { kind: "sleep", sleepState: "asleep", sourceText: "睡" }),
    entry("2026-12-12T02:13", { kind: "sleep", sleepState: "awake", sourceText: "醒" }),
    entry("2026-12-12T22:10", { kind: "sleep", sleepState: "asleep", sourceText: "睡" }),
    entry("2026-12-13T02:13", { kind: "sleep", sleepState: "awake", sourceText: "醒" }),
  ];
  const refreshed = reports.refreshReport(original, entries, new Date(2026, 11, 13, 9));
  assert.equal(refreshed.metrics[2]!.value, "4 小时 3 分");
  assert.equal(reports.reportChanged(original, entries, new Date(2026, 11, 13, 9)), true);
});
