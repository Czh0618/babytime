import { test } from "node:test";
import assert from "node:assert/strict";
import {
  batchReviewRequest, formatObservationNote, isObservationSettling, nearbyEntries,
  nearbyEntriesInRange, observationTime, reviewRequest, suggestObservationReason,
  summarizeObservation, summarizeObservationBatch,
} from "../src/domain/observation-review.ts";
import type { ObservationCandidate } from "../src/domain/observations.ts";
import type { GrowthEntry } from "../src/types.ts";

const item: ObservationCandidate = {
  id: "candidate", version: 3, babyId: "a", room: null, status: "pending", recordId: null,
  evidence: [{ id: "event", deviceId: "device", eventId: "signal", bindingVersion: 1, kind: "sound",
    timeZone: "Asia/Shanghai", occurredAt: "2026-12-12T18:13:00Z", receivedAt: "2026-12-12T18:15:00Z" }],
};
const milk: GrowthEntry = { id: "milk", babyId: "a", capturedAt: "2026-12-13T02:16", title: "喂奶",
  care: { kind: "feeding", amountMl: 90, sourceText: "奶" }, favorite: false, tag: "喂奶",
  milestone: false, note: "", updatedAt: "2026-12-12T18:17:00Z" };

test("核对卡按证据时区展示发生时间，附近手记只引用所选宝宝，包含结束在附近的睡眠", () => {
  const time = observationTime(item.evidence[0]!);
  assert.equal(time, "2026-12-13T02:13");
  const sleep: GrowthEntry = { ...milk, id: "sleep", capturedAt: "2026-12-12T22:10",
    care: { kind: "sleep", sleepState: "duration", durationMinutes: 243, sourceText: "" } };
  const entries = [milk, sleep, { ...milk, id: "other", babyId: "b" }, { ...milk, id: "demo", demo: true },
    { ...milk, id: "old", capturedAt: "2026-12-12T02:16" }];
  assert.deepEqual(nearbyEntries(entries, "a", time).map(entry => entry.id).sort(), ["milk", "sleep"]);
  assert.deepEqual(nearbyEntries(entries, "", time), []);
});

test("房间候选必须指定宝宝，调整归属或时间使用显式操作，合并携带手记版本", () => {
  const time = observationTime(item.evidence[0]!);
  const roomItem = { ...item, babyId: null, room: "房间" };
  assert.throws(() => reviewRequest(roomItem, "accept", "", time, "one"), /宝宝/);
  assert.equal(reviewRequest(item, "accept", "b", time, "two").decision, "adjust");
  assert.equal(reviewRequest(item, "accept", "a", "2026-12-13T02:15", "three").decision, "adjust");
  const merged = reviewRequest(item, "merge", "a", time, "four", milk);
  assert.equal(merged.recordUpdatedAt, milk.updatedAt);
  assert.equal(merged.care, undefined);
  assert.throws(() => reviewRequest(roomItem, "merge", "a", time, "five", { ...milk, babyId: "b" }), /手记/);
  assert.deepEqual(reviewRequest(roomItem, "ignore", "", time, "six"), { operationId: "six", version: 3, decision: "ignore" });
  const diaperReq = reviewRequest(item, "accept", "a", time, "seven", undefined, { kind: "diaper", diaper: "dirty", sourceText: "拉粑粑" });
  assert.equal(diaperReq.care?.kind, "diaper");
  assert.equal(diaperReq.care?.diaper, "dirty");
  const twentyFiveLater = { ...milk, id: "late", capturedAt: "2026-12-13T02:38" };
  assert.deepEqual(nearbyEntries([milk, twentyFiveLater], "a", time, 20).map(e => e.id), ["milk"]);
  assert.deepEqual(nearbyEntries([milk, twentyFiveLater], "a", time, 30).map(e => e.id), ["milk", "late"]);
});

test("观察汇总跨度、冷静期、区间匹配与原因推荐", () => {
  const episode: ObservationCandidate = {
    id: "ep", version: 1, babyId: "a", room: "卧室", status: "pending", recordId: null,
    evidence: [
      { id: "e3", deviceId: "dad", eventId: "s3", bindingVersion: 1, kind: "sound", timeZone: "Asia/Shanghai",
        occurredAt: "2026-12-12T18:21:00Z", receivedAt: "2026-12-12T18:21:05Z", data: { sound: "cry" } },
      { id: "e1", deviceId: "mom", eventId: "s1", bindingVersion: 1, kind: "sound", timeZone: "Asia/Shanghai",
        occurredAt: "2026-12-12T18:13:00Z", receivedAt: "2026-12-12T18:13:05Z", data: { sound: "cry" } },
      { id: "e2", deviceId: "mom", eventId: "s2", bindingVersion: 1, kind: "sound", timeZone: "Asia/Shanghai",
        occurredAt: "2026-12-12T18:17:00Z", receivedAt: "2026-12-12T18:17:05Z", data: { sound: "cry" } },
    ],
  };
  const summary = summarizeObservation(episode)!;
  assert.equal(summary.spanText, "02:13–02:21");
  assert.equal(summary.durationMinutes, 8);
  assert.equal(summary.signalCount, 3);
  assert.deepEqual(summary.deviceIds, ["mom", "dad"]);
  assert.equal(summary.summaryText, "02:13–02:21 疑似哭声（3 次，约 8 分钟）");

  assert.equal(isObservationSettling(episode, Date.parse("2026-12-12T18:22:30Z")), true);
  assert.equal(isObservationSettling(episode, Date.parse("2026-12-12T18:25:00Z")), false);

  const lateFeed: GrowthEntry = { ...milk, id: "late-feed", capturedAt: "2026-12-13T02:38" };
  assert.deepEqual(nearbyEntriesInRange([lateFeed], "a", summary.startAt, summary.endAt, 20).map(e => e.id), ["late-feed"]);

  const asleep: GrowthEntry = { ...milk, id: "asleep", capturedAt: "2026-12-13T00:10",
    care: { kind: "sleep", sleepState: "asleep", sourceText: "睡着" } };
  assert.equal(suggestObservationReason([asleep], "a", episode).mode, "sleep");

  const justFed: GrowthEntry = { ...milk, id: "just-fed", capturedAt: "2026-12-13T01:55" };
  const afterFeed = suggestObservationReason([justFed], "a", episode);
  assert.equal(afterFeed.mode, "note");
  assert.equal(afterFeed.notePreset, "闹觉");
  assert.match(afterFeed.noteText ?? "", /02:13–02:21/);
  assert.match(afterFeed.reason, /刚喂奶/);

  const longAgoFed: GrowthEntry = { ...milk, id: "old-fed", capturedAt: "2026-12-12T23:00" };
  assert.equal(suggestObservationReason([longAgoFed], "a", episode).mode, "feeding");

  const regularFeeds: GrowthEntry[] = [
    { ...milk, id: "f1", capturedAt: "2026-12-12T17:00" },
    { ...milk, id: "f2", capturedAt: "2026-12-12T19:00" },
    { ...milk, id: "f3", capturedAt: "2026-12-12T21:00" },
    { ...milk, id: "f4", capturedAt: "2026-12-12T23:00" },
  ];
  const refSuggestion = suggestObservationReason(regularFeeds, "a", episode);
  assert.equal(refSuggestion.mode, "feeding");
  assert.match(refSuggestion.reason, /已过近期参考喂奶窗口/);
  assert.match(refSuggestion.reason, /193 分钟/);
});

test("多段观察合并请求汇总区间与数量，并在改宝宝或改时间时显式标记 adjust", () => {
  const first: ObservationCandidate = {
    id: "c1", version: 2, babyId: "a", room: null, status: "pending", recordId: null,
    evidence: [{ id: "e1", deviceId: "mom", eventId: "s1", bindingVersion: 1, kind: "sound",
      timeZone: "Asia/Shanghai", occurredAt: "2026-12-12T18:10:00Z", receivedAt: "2026-12-12T18:10:05Z", data: { sound: "cry" } }],
  };
  const second: ObservationCandidate = {
    id: "c2", version: 1, babyId: "a", room: null, status: "pending", recordId: null,
    evidence: [{ id: "e2", deviceId: "dad", eventId: "s2", bindingVersion: 1, kind: "sound",
      timeZone: "Asia/Shanghai", occurredAt: "2026-12-12T18:22:00Z", receivedAt: "2026-12-12T18:22:05Z", data: { sound: "cry" } }],
  };
  const combined = summarizeObservationBatch([first, second])!;
  assert.equal(combined.spanText, "02:10–02:22");
  assert.equal(combined.signalCount, 2);
  assert.equal(combined.durationMinutes, 12);
  assert.equal(formatObservationNote("闹觉", combined), "闹觉（02:10–02:22，2 次，约 12 分钟）");

  const req = batchReviewRequest([first, second], "accept", "a", combined.startAt, "batch-1");
  assert.equal(req.decision, "accept");
  assert.deepEqual(req.items, [{ id: "c1", version: 2 }, { id: "c2", version: 1 }]);
  assert.equal(req.care?.kind, "note");
  assert.match(req.care?.sourceText ?? "", /02:10–02:22/);

  const adjusted = batchReviewRequest([first, second], "accept", "b", combined.startAt, "batch-2");
  assert.equal(adjusted.decision, "adjust");

  const ignored = batchReviewRequest([first, second], "ignore", "", "", "batch-3");
  assert.deepEqual(ignored, { operationId: "batch-3", items: [{ id: "c1", version: 2 }, { id: "c2", version: 1 }], decision: "ignore" });
  assert.throws(() => batchReviewRequest([], "ignore", "", "", "batch-empty"), /至少选择/);
});
