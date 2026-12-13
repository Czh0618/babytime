import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../server/sync.ts";
import { openBotStore } from "../server/bot/store.ts";
import { buildCareReport, careReportText } from "../src/domain/care-report.ts";
import type { GrowthEntry } from "../src/types.ts";
import type { BotDataSnapshot } from "../server/bot/types.ts";

async function api() {
  const module = await import("../server/bot/report-refresh.ts").catch(() => null);
  assert.ok(module, "报告刷新模块必须可用");
  return module;
}

function feed(id: string, capturedAt: string, amountMl: number, babyId?: string): GrowthEntry {
  return { id, babyId, capturedAt, title: "喂奶", note: "", tag: "照护", favorite: false, milestone: false, care: { kind: "feeding", amountMl, sourceText: "奶" } };
}

function setup() {
  const store = openStore(":memory:");
  const botStore = openBotStore(store.db);
  const initial = [feed("one", "2026-12-12T20:00", 90, "b1")];
  const report = buildCareReport(initial, { period: "day", babyName: "甲", now: new Date(2026, 11, 12, 21, 1) });
  const message = botStore.addMessage({ babyId: "b1", role: "assistant", content: careReportText(report), cards: [], meta: { report }, source: "chat" });
  const data: BotDataSnapshot = { profiles: [{ id: "b1", name: "甲", birthDate: "2026-01-01" }, { id: "b2", name: "乙", birthDate: "2026-01-01" }], entries: [...initial, feed("late", "2026-12-12T20:30", 80, "b1"), feed("other", "2026-12-12T20:40", 999, "b2"), feed("legacy", "2026-12-12T20:50", 10)], vaccinations: [] };
  return { store, botStore, message, data, report };
}

test("重新生成独立报告并保留原快照，旧无归属记录只归默认宝宝", async (t) => {
  const { refreshBotReport } = await api();
  const { store, botStore, message, data, report } = setup();
  t.after(() => store.close());
  const next = refreshBotReport(botStore, data, "b1", message.id, new Date(2026, 11, 13, 9));
  assert.ok(next);
  assert.notEqual(next.id, message.id);
  assert.equal(next.meta.report?.metrics[1]?.value, "180 ml");
  assert.equal(next.meta.report?.to, "2026-12-12");
  assert.match(next.content, /180 ml/);
  assert.equal(next.cards[1]?.detail, "180 ml");
  assert.deepEqual(botStore.getMessage(message.id)?.meta.report, report);
  assert.deepEqual(botStore.getMessage(next.id)?.meta.report, next.meta.report);
});

test("无效宝宝、跨宝宝、删除消息与普通消息均不能生成报告；归档报告可刷新", async (t) => {
  const { refreshBotReport } = await api();
  const { store, botStore, message, data } = setup();
  t.after(() => store.close());
  const now = new Date(2026, 11, 13, 9);
  assert.equal(refreshBotReport(botStore, data, "b2", message.id, now), undefined);
  assert.equal(refreshBotReport(botStore, data, "missing", message.id, now), undefined);
  assert.equal(refreshBotReport(botStore, data, "b1", "missing", now), undefined);
  const plain = botStore.addMessage({ babyId: "b1", role: "assistant", content: "普通消息" });
  assert.equal(refreshBotReport(botStore, data, "b1", plain.id, now), undefined);
  botStore.manageMessages("b1", [message.id], "archive");
  assert.ok(refreshBotReport(botStore, data, "b1", message.id, now));
  botStore.manageMessages("b1", [message.id], "delete");
  assert.equal(refreshBotReport(botStore, data, "b1", message.id, now), undefined);
});

test("列表标记只标记所属宝宝报告，同范围重复快照复用计算", async (t) => {
  const { markReportChanges, refreshBotReport } = await api();
  const { store, botStore, message, data } = setup();
  t.after(() => store.close());
  const now = new Date(2026, 11, 13, 9);
  const updated = refreshBotReport(botStore, data, "b1", message.id, now)!;
  const other = botStore.addMessage({ babyId: "b2", role: "assistant", content: message.content, meta: message.meta });
  const plain = botStore.addMessage({ babyId: "b1", role: "assistant", content: "普通消息" });
  let reads = 0;
  const measured = { ...data, entries: data.entries.map((item) => new Proxy(item, { get(target, key, receiver) { if (key === "care") reads++; return Reflect.get(target, key, receiver); } })) };
  const one = markReportChanges([message], measured, "b1", now);
  const readsForOne = reads;
  reads = 0;
  const marked = markReportChanges([message, updated, other, plain], measured, "b1", now);
  assert.equal(reads, readsForOne);
  assert.equal(one[0]?.reportChanged, true);
  assert.equal(marked[0]?.reportChanged, true);
  assert.equal(marked[1]?.reportChanged, false);
  assert.equal(marked[2]?.reportChanged, undefined);
  assert.equal(marked[3]?.reportChanged, undefined);
  assert.equal("reportChanged" in message, false);
});
