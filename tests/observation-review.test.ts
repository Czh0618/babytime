import { test } from "node:test";
import assert from "node:assert/strict";
import { nearbyEntries, observationTime, reviewRequest } from "../src/domain/observation-review.ts";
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
