import { test } from "node:test";
import assert from "node:assert/strict";
import * as botTools from "../server/bot/tools.ts";
import { careIntent, writeDecision } from "../src/domain/care-intent.ts";

const now = new Date("2026-12-12T16:30:00");

test("模型漏传时间、醒来状态和吸奶方式时保留原文事实，同一证据不可驱动两次直存", () => {
  const context = (originalText: string): botTools.BotToolContext => ({
    babyId: "baby", originalText, entries: [], vaccinations: [], now, refs: new Map(),
    plans: [], memoryWrites: [], savedMemories: [], botStore: {} as botTools.BotToolContext["botStore"],
  });
  const wake = context("十分钟前醒来了");
  botTools.executeBotTool("create_care_record", { kind: "sleep" }, wake);
  const item = wake.plans[0]!.after[0]!;
  assert.equal(item.kind, "entry");
  if (item.kind === "entry") {
    assert.equal(item.payload.care?.sleepState, "awake");
    assert.equal(item.payload.capturedAt, "2026-12-12T16:20");
  }
  const pump = context("刚刚吸奶80毫升");
  const args = { kind: "feeding", fields: { amountMl: 80 } };
  botTools.executeBotTool("create_care_record", args, pump);
  const first = pump.plans[0]!.after[0]!;
  assert.equal(first.kind === "entry" && first.payload.care?.feedingMethod, "pump");
  botTools.executeBotTool("create_care_record", args, pump);
  assert.equal(pump.plans.filter(plan => !plan.requireConfirm).length, 1);
});

test("共享判断区分问题、计划、推测和明确事实", () => {
  assert.equal(careIntent("宝宝睡着了吗？"), "question");
  assert.equal(careIntent("待会喂奶"), "uncertain");
  assert.equal(careIntent("奶瓶里还有 90 毫升"), "uncertain");
  assert.equal(careIntent("刚刚喂奶九十毫升"), "event");
  assert.equal(careIntent("换了衣服"), "other");
  assert.equal(writeDecision("待会喂奶", "feeding", false), "reject");
  assert.equal(writeDecision("好像喂奶了", "feeding", false), "review");
  assert.equal(writeDecision("喂奶 90 毫升", "feeding", false), "save");
  assert.equal(writeDecision("头围 40 厘米", "measurement", false), "review");
  assert.equal(writeDecision("备注 宝宝今天很开心", "note", false), "save");
});

test("创建工具以实际原文而非模型自报原文决定拒绝或确认", () => {
  const context = (originalText: string): botTools.BotToolContext => ({
    babyId: "baby", originalText, entries: [], vaccinations: [], now, refs: new Map(),
    plans: [], memoryWrites: [], savedMemories: [], botStore: {} as botTools.BotToolContext["botStore"],
  });
  const args = { kind: "feeding", sourceText: "喂奶 120 毫升", fields: { amountMl: 120 } };
  const question = context("宝宝一顿喝 90 毫升算多吗？");
  assert.equal(botTools.executeBotTool("create_care_record", args, question).failed, true);
  assert.equal(question.plans.length, 0);
  const mismatch = context("刚刚喂奶 90 毫升");
  botTools.executeBotTool("create_care_record", args, mismatch);
  assert.equal(mismatch.plans[0]!.requireConfirm, true);
  const item = mismatch.plans[0]!.after[0]!;
  assert.equal(item.kind, "entry");
  if (item.kind === "entry") assert.equal(item.payload.care!.sourceText, "刚刚喂奶 90 毫升");
  const vague = context("昨晚喂奶 90 毫升");
  botTools.executeBotTool("create_care_record", { ...args, at: "2026-12-11T22:00" }, vague);
  const pending = vague.plans[0]!.after[0]!;
  assert.equal(pending.kind, "entry");
  if (pending.kind === "entry") assert.equal(pending.payload.capturedAt, "");
});

test("未提喂奶方式时丢弃模型补充，原文明确方式冲突时仍需确认", () => {
  const context = (originalText: string): botTools.BotToolContext => ({
    babyId: "baby", originalText, entries: [], vaccinations: [], now, refs: new Map(),
    plans: [], memoryWrites: [], savedMemories: [], botStore: {} as botTools.BotToolContext["botStore"],
  });
  const args = { kind: "feeding", fields: { amountMl: 80, feedingMethod: "bottle-formula" } };
  const unspecified = context("刚刚喝了 80 毫升奶");
  botTools.executeBotTool("create_care_record", args, unspecified);
  assert.equal(unspecified.plans[0]!.requireConfirm, false);
  const record = unspecified.plans[0]!.after[0]!;
  assert.equal(record.kind, "entry");
  if (record.kind === "entry") assert.equal(record.payload.care!.feedingMethod, undefined);
  const conflict = context("刚刚瓶喂母乳 80 毫升");
  botTools.executeBotTool("create_care_record", args, conflict);
  assert.equal(conflict.plans[0]!.requireConfirm, true);
});

test("模型创建只采用家长原文中的事件和字段依据", () => {
  const inspect = (botTools as Record<string, unknown>).assessCareRecordEvidence as
    (text: string, kind: string, fields: Record<string, unknown>, now: Date, at?: string) => { decision: string; needsTimeConfirmation: boolean };
  const evidence = (text: string, kind: string, fields: Record<string, unknown>) => inspect(text, kind, fields, now).decision;
  assert.equal(typeof inspect, "function");
  assert.equal(evidence("宝宝一顿喝 90 毫升算多吗", "feeding", { amountMl: 90 }), "reject");
  assert.equal(evidence("待会喂奶 90 毫升", "feeding", { amountMl: 90 }), "reject");
  assert.equal(evidence("刚刚喂奶 90 毫升", "feeding", { amountMl: 90 }), "save");
  assert.equal(evidence("刚刚喂奶 90 毫升", "feeding", { amountMl: 120 }), "review");
  assert.equal(evidence("刚刚喂奶 90 毫升", "diaper", { diaper: "wet" }), "review");
  assert.equal(evidence("喂奶 90 毫升，头围 40 厘米", "measurement", { headCm: 40 }), "review");
  assert.equal(evidence("昨晚喂奶 90 毫升", "feeding", { amountMl: 90 }), "review");
  const inventedTime = inspect("昨晚喂奶 90 毫升", "feeding", { amountMl: 90 }, now, "2026-12-11T22:00");
  assert.equal(inventedTime.needsTimeConfirmation, true);
  assert.equal(inventedTime.decision, "review");
  const vagueTime = inspect("晚上喂奶 90 毫升", "feeding", { amountMl: 90 }, now, "2026-12-12T16:30");
  assert.equal(vagueTime.needsTimeConfirmation, true);
  assert.equal(vagueTime.decision, "review");
});

test("待确认的发生时间不会被替换成现在", () => {
  const built = botTools.createCareRecordEntry({
    babyId: "baby", kind: "feeding", needsTimeConfirmation: true,
    sourceText: "昨晚喂奶 90 毫升", fields: { amountMl: 90 }, now,
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.equal(built.entry.capturedAt, "");
  assert.match(built.entry.care!.sourceText, /昨晚/);
  assert.equal(built.requireConfirm, true);
});

test("原话截断时仍保留发生时间提示", () => {
  const built = botTools.createCareRecordEntry({
    babyId: "baby", kind: "feeding", needsTimeConfirmation: true,
    sourceText: "喂奶".repeat(300), timeHint: "昨晚", now,
  });
  assert.equal(built.ok, true);
  if (built.ok) assert.match(built.entry.care!.sourceText, /昨晚/);
});
