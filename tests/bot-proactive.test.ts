import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../server/sync.ts";
import { openBotStore } from "../server/bot/store.ts";
import { isQuietHours, normalizeRuleConfig, PROACTIVE_RULE_DEFINITIONS, runProactiveTick } from "../server/bot/proactive.ts";
import type { GrowthEntry } from "../src/types.ts";

test("夜间免打扰窗口判断支持跨午夜与同日区间", () => {
  assert.equal(isQuietHours(new Date(2026, 10, 29, 23, 0), "22:00", "07:00"), true);
  assert.equal(isQuietHours(new Date(2026, 10, 29, 6, 59), "22:00", "07:00"), true);
  assert.equal(isQuietHours(new Date(2026, 10, 29, 7, 0), "22:00", "07:00"), false);
  assert.equal(isQuietHours(new Date(2026, 10, 29, 21, 59), "22:00", "07:00"), false);
  assert.equal(isQuietHours(new Date(2026, 10, 29, 13, 30), "13:00", "14:00"), true);
});

function reportEntry(id: string, capturedAt: string, babyId?: string, amountMl = 90): GrowthEntry {
  return { id, babyId, title: "喂养", note: "", capturedAt, tag: "喂奶", milestone: false, favorite: false, care: { kind: "feeding", amountMl, sourceText: "奶" } };
}

function reportSetup(entries: GrowthEntry[]) {
  const store = openStore(":memory:");
  const botStore = openBotStore(store.db);
  store.push({
    deviceId: "app-1",
    records: entries.map((entry) => ({ kind: "entry", id: entry.id, payload: { ...entry } })),
    singletons: { profiles: [{ id: "b1", name: "小满", birthDate: "2026-07-13" }, { id: "b2", name: "二宝", birthDate: "2026-10-01" }] },
  });
  for (const rule of PROACTIVE_RULE_DEFINITIONS) {
    if (rule.ruleKind === "weekly_digest" || rule.ruleKind === "monthly_digest") continue;
    for (const babyId of ["b1", "b2"]) botStore.upsertRule(babyId, rule.ruleKind, false, rule.defaultConfig);
  }
  return { store, botStore, loadData: store.botData };
}

test("喂奶提醒排除辅食、吸奶和未来记录", async (t) => {
  const entries = ["06:00", "09:00", "12:00", "15:00"].map((time) => reportEntry(time, `2026-11-29T${time}`, "b1"));
  entries.push(
    { ...reportEntry("solid", "2026-11-29T16:00", "b1"), care: { kind: "feeding", feedingMethod: "solid", sourceText: "辅食" } },
    { ...reportEntry("pump", "2026-11-29T17:00", "b1"), care: { kind: "feeding", feedingMethod: "pump", sourceText: "吸奶" } },
    reportEntry("future", "2026-11-29T20:00", "b1"),
  );
  const deps = reportSetup(entries);
  t.after(() => deps.store.close());
  deps.botStore.upsertRule("b1", "feeding_window_hint", true, { offsetMinutes: 30 });
  const messages = await runProactiveTick(deps, new Date(2026, 10, 29, 18, 31));
  const message = messages.find((item) => item.meta.ruleKind === "feeding_window_hint");
  assert.ok(message);
  assert.match(message.content, /18:00/);
  assert.equal(message.cards[0]?.entryId, "15:00");
});

test("周报默认开启，周一计划时刻生成上周快照，并发及重新打开数据库均不重发", async (t) => {
  const deps = reportSetup([reportEntry("weekly", "2026-11-29T08:00", "b1")]);
  t.after(() => deps.store.close());
  const before = await runProactiveTick(deps, new Date(2026, 10, 30, 8, 59));
  assert.equal(before.length, 0);
  const now = new Date(2026, 10, 30, 9);
  const results = await Promise.all([runProactiveTick(deps, now), runProactiveTick(deps, now)]);
  const reports = results.flat();
  assert.equal(reports.length, 1);
  assert.equal(reports[0]!.meta.ruleKind, "weekly_digest");
  assert.deepEqual([reports[0]!.meta.report?.from, reports[0]!.meta.report?.to], ["2026-11-23", "2026-11-29"]);
  assert.equal(reports[0]!.meta.report?.metrics[1]!.value, "90 ml");
  const reopened = openBotStore(deps.store.db);
  assert.equal((await runProactiveTick({ ...deps, botStore: reopened }, now)).length, 0);
  assert.deepEqual(reopened.getMessage(reports[0]!.id)?.meta.report, reports[0]!.meta.report);
});

test("周报月报按周期计划时刻补发，月报只覆盖上一个自然月", async (t) => {
  const deps = reportSetup([
    reportEntry("november", "2026-11-29T08:00", "b1", 120),
    reportEntry("october", "2026-10-30T08:00", "b1", 300),
    reportEntry("december", "2026-12-01T08:00", "b1", 500),
  ]);
  t.after(() => deps.store.close());
  assert.equal((await runProactiveTick(deps, new Date(2026, 11, 1, 6, 30))).length, 0);
  const results = await runProactiveTick(deps, new Date(2026, 11, 2, 7, 30));
  assert.equal(results.length, 2);
  const monthly = results.find((message) => message.meta.ruleKind === "monthly_digest")!.meta.report!;
  assert.deepEqual([monthly.from, monthly.to, monthly.totalDays], ["2026-11-01", "2026-11-30", 30]);
  assert.equal(monthly.metrics[1]!.value, "120 ml");
  assert.equal(results.find((message) => message.meta.ruleKind === "weekly_digest")!.meta.report?.metrics[1]!.value, "120 ml");
  assert.equal((await runProactiveTick(deps, new Date(2026, 11, 3, 10))).length, 0);
});

test("周期报告按宝宝隔离，旧无归属记录只计入默认宝宝", async (t) => {
  const deps = reportSetup([
    reportEntry("first", "2026-11-29T08:00", "b1", 90),
    reportEntry("legacy", "2026-11-29T09:00", undefined, 30),
    reportEntry("second", "2026-11-29T10:00", "b2", 50),
  ]);
  t.after(() => deps.store.close());
  const results = await runProactiveTick(deps, new Date(2026, 10, 30, 9));
  assert.equal(results.length, 2);
  assert.equal(results.find((message) => message.babyId === "b1")!.meta.report?.metrics[1]!.value, "120 ml");
  assert.equal(results.find((message) => message.babyId === "b2")!.meta.report?.metrics[1]!.value, "50 ml");
});

test("无记录周期不自动发空报告，关闭规则不推送，提前手动生成后计划时刻不重发", async (t) => {
  const deps = reportSetup([]);
  t.after(() => deps.store.close());
  assert.equal((await runProactiveTick(deps, new Date(2026, 10, 30, 9))).length, 0);
  const record = reportEntry("added", "2026-11-29T08:00", "b1");
  deps.store.push({ deviceId: "app-1", records: [{ kind: "entry", id: record.id, payload: { ...record } }] });
  deps.botStore.upsertRule("b1", "weekly_digest", false, { hour: 9 });
  assert.equal((await runProactiveTick(deps, new Date(2026, 10, 30, 9))).length, 0);
  deps.botStore.upsertRule("b1", "weekly_digest", true, { hour: 9 });
  const manual = await runProactiveTick(deps, new Date(2026, 10, 30, 8), { force: true });
  assert.equal(manual.length, 1);
  assert.equal((await runProactiveTick(deps, new Date(2026, 10, 30, 9))).length, 0);
});

test("主动管家触发日报、交接摘要、疫苗提醒、长睡眠防忘关与幂等去重", async () => {
  const store = openStore(":memory:");
  const botStore = openBotStore(store.db);
  store.push({
    deviceId: "app-1",
    records: [
      {
        kind: "entry",
        id: "e1",
        payload: {
          id: "e1",
          babyId: "b1",
          title: "配方奶 120 ml",
          note: "",
          capturedAt: "2026-11-29T08:00",
          tag: "喂奶",
          milestone: false,
          favorite: false,
          care: { kind: "feeding", feedingMethod: "bottle-formula", amountMl: 120, sourceText: "120" },
        },
      },
      {
        kind: "entry",
        id: "e-sleep",
        payload: {
          id: "e-sleep",
          babyId: "b1",
          title: "睡着了",
          note: "",
          capturedAt: "2026-11-29T10:00",
          tag: "睡眠",
          milestone: false,
          favorite: false,
          care: { kind: "sleep", sleepState: "asleep", sourceText: "睡着" },
        },
      },
    ],
    singletons: {
      profiles: [{ id: "b1", name: "小满", birthDate: "2026-07-13" }],
    },
  });

  const quietNow = new Date(2026, 10, 29, 22, 30);
  const quietRun = await runProactiveTick({ botStore, loadData: store.botData }, quietNow);
  assert.equal(quietRun.length, 0);

  const eveningNow = new Date(2026, 10, 29, 21, 5);
  const firstRun = await runProactiveTick({ botStore, loadData: store.botData }, eveningNow);
  assert.equal(firstRun.length, 4);
  const digest = firstRun.find((m) => m.meta.ruleKind === "daily_digest");
  assert.ok(digest);
  assert.match(digest.content, /120 ml/);
  assert.equal(digest.meta.usedAi, false);
  assert.equal(digest.meta.report?.period, "day");
  assert.equal(digest.meta.report?.from, "2026-11-29");

  const secondRun = await runProactiveTick({ botStore, loadData: store.botData }, eveningNow);
  assert.equal(secondRun.length, 0);

  assert.equal(botStore.unreadByBaby().b1, 4);
  store.close();
});

test("并发巡检不重复推送，且单通道异常不阻断其他通道", async () => {
  const store = openStore(":memory:");
  const botStore = openBotStore(store.db);
  store.push({
    deviceId: "app-1",
    records: [
      {
        kind: "entry",
        id: "e1",
        payload: {
          id: "e1",
          babyId: "b1",
          title: "配方奶 120 ml",
          note: "",
          capturedAt: "2026-11-29T08:00",
          tag: "喂奶",
          milestone: false,
          favorite: false,
          care: { kind: "feeding", feedingMethod: "bottle-formula", amountMl: 120, sourceText: "120" },
        },
      },
    ],
    singletons: { profiles: [{ id: "b1", name: "小满", birthDate: "2026-07-13" }] },
  });

  let delivered = 0;
  const channels = [
    {
      name: "broken",
      async handleReply() {},
      async sendProactive() {
        throw new Error("channel down");
      },
    },
    {
      name: "ok",
      async handleReply() {},
      async sendProactive() {
        delivered++;
      },
    },
  ];

  const eveningNow = new Date(2026, 10, 29, 21, 5);
  const [r1, r2] = await Promise.all([
    runProactiveTick({ botStore, loadData: store.botData, channels }, eveningNow),
    runProactiveTick({ botStore, loadData: store.botData, channels }, eveningNow),
  ]);
  const digests = [...r1, ...r2].filter((m) => m.meta.ruleKind === "daily_digest");
  assert.equal(digests.length, 1);
  assert.equal(digests[0]!.meta.local, true);
  assert.ok(delivered >= 1);

  const after = await runProactiveTick({ botStore, loadData: store.botData }, eveningNow);
  assert.equal(after.length, 0);

  const normalized = normalizeRuleConfig("daily_digest", {
    hour: "" as unknown as number,
    minute: 99,
    quietStart: "invalid",
    quietEnd: "06:30",
  });
  assert.equal(normalized.hour, 21);
  assert.equal(normalized.minute, 59);
  assert.equal(normalized.quietStart, "22:00");
  assert.equal(normalized.quietEnd, "06:30");
  store.close();
});

test("待核对设备观察超过延迟时长后归入家庭待办，夜间免打扰静默并在早晨合并提醒", async () => {
  const store = openStore(":memory:");
  const botStore = openBotStore(store.db);
  store.push({
    deviceId: "dev-1",
    singletons: { profiles: [{ id: "b1", name: "团子", birthDate: "2026-08-01" }] },
  });
  for (const rule of PROACTIVE_RULE_DEFINITIONS) {
    if (rule.ruleKind !== "observation_digest") botStore.upsertRule("b1", rule.ruleKind, false, rule.defaultConfig);
  }
  const makePending = (id: string, occurredAt: string, receivedAt: string) => ({
    id, babyId: "b1", room: null, version: 1, status: "pending" as const, recordId: null,
    evidence: [{ id: `ev-${id}`, deviceId: "d1", eventId: `e-${id}`, bindingVersion: 1, kind: "sound" as const,
      occurredAt, receivedAt, timeZone: "Asia/Shanghai", data: { sound: "cry" as const } }],
  });
  const overnight = [
    makePending("c1", "2026-12-13T18:13:00Z", "2026-12-13T18:13:05Z"),
    makePending("c2", "2026-12-13T21:08:00Z", "2026-12-13T21:08:05Z"),
  ];
  const deps = { botStore, loadData: store.botData, pendingObservations: () => overnight };
  assert.equal((await runProactiveTick(deps, new Date(2026, 11, 14, 2, 40))).length, 0);

  const morning = await runProactiveTick(deps, new Date(2026, 11, 14, 7, 5));
  assert.equal(morning.length, 1);
  assert.equal(morning[0]!.meta.ruleKind, "observation_digest");
  assert.match(morning[0]!.content, /2 段设备观察待核对/);
  assert.match(morning[0]!.content, /02:13 疑似哭声/);
  assert.match(morning[0]!.content, /05:08 疑似哭声/);
  assert.equal(morning[0]!.cards.length, 2);
  assert.equal((await runProactiveTick(deps, new Date(2026, 11, 14, 7, 10))).length, 0);

  const dayStart = new Date(2026, 11, 14, 14, 0);
  const daytime = [makePending("c3", dayStart.toISOString(), dayStart.toISOString())];
  const dayDeps = { botStore, loadData: store.botData, pendingObservations: () => daytime };
  assert.equal((await runProactiveTick(dayDeps, new Date(dayStart.getTime() + 10 * 60_000))).length, 0);
  const after20 = await runProactiveTick(dayDeps, new Date(dayStart.getTime() + 20 * 60_000));
  assert.equal(after20.length, 1);
  assert.match(after20[0]!.content, /1 段设备观察待核对/);

  // 仍在持续哭声中（末次信号未满 20 分钟）不抢跑推送
  const ongoingEpisode = {
    id: "c4", babyId: "b1", room: null, version: 1, status: "pending" as const, recordId: null,
    evidence: [
      { id: "ev-c4-1", deviceId: "d1", eventId: "e-c4-1", bindingVersion: 1, kind: "sound" as const,
        occurredAt: "2026-12-14T06:00:00Z", receivedAt: "2026-12-14T06:00:05Z", timeZone: "Asia/Shanghai", data: { sound: "cry" as const } },
      { id: "ev-c4-2", deviceId: "d1", eventId: "e-c4-2", bindingVersion: 1, kind: "sound" as const,
        occurredAt: "2026-12-14T06:08:00Z", receivedAt: "2026-12-14T06:08:05Z", timeZone: "Asia/Shanghai", data: { sound: "cry" as const } },
      { id: "ev-c4-3", deviceId: "d1", eventId: "e-c4-3", bindingVersion: 1, kind: "sound" as const,
        occurredAt: "2026-12-14T06:16:00Z", receivedAt: "2026-12-14T06:16:05Z", timeZone: "Asia/Shanghai", data: { sound: "cry" as const } },
    ],
  };
  const episodeDeps = { botStore, loadData: store.botData, pendingObservations: () => [ongoingEpisode] };
  // 距离首次信号 22 分钟，但距离末次信号仅 6 分钟
  assert.equal((await runProactiveTick(episodeDeps, new Date("2026-12-14T06:22:00Z"))).length, 0);
  // 距离上次 14:20 推送不足 60 分钟冷却，即使已满 20 分钟也节流不刷屏
  assert.equal((await runProactiveTick(episodeDeps, new Date("2026-12-14T06:40:00Z"))).length, 0);
  // 超过 60 分钟冷却后汇总推送，包含时间跨度与次数
  const afterCooldown = await runProactiveTick(episodeDeps, new Date("2026-12-14T07:21:00Z"));
  assert.equal(afterCooldown.length, 1);
  assert.match(afterCooldown[0]!.content, /14:00–14:16 疑似哭声（3 次，约 16 分钟）/);
  // 积压缩小不重推
  const shrunkDeps = { botStore, loadData: store.botData, pendingObservations: () => [] };
  assert.equal((await runProactiveTick(shrunkDeps, new Date("2026-12-14T08:30:00Z"))).length, 0);
  store.close();
});
