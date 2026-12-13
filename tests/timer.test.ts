import { test } from "node:test";
import assert from "node:assert/strict";
import * as timerDomain from "../src/domain/timer.ts";
import type { GrowthEntry } from "../src/types.ts";
import {
  elapsedSeconds,
  feedingSideMinutes,
  formatClock,
  isTimerPaused,
  parseActiveTimer,
  parseActiveTimers,
  pauseTimer,
  resumeTimer,
  startTimer,
  switchTimerSide,
  timerDraft,
} from "../src/domain/timer.ts";

const at = (iso: string) => new Date(iso);

const sleepingEntry = (id: string, capturedAt: string, sleepState: "asleep" | "awake" = "asleep"): GrowthEntry => ({
  id, title: "睡眠", note: "", capturedAt, tag: "睡眠", milestone: false, favorite: false,
  care: { kind: "sleep", sleepState, sourceText: "睡眠" },
});

const syncFresh = { configured: true, enabled: true, running: false, error: "", lastAt: "2026-11-07T15:55:00" };

test("亲喂到期只提示核对，暂停和恢复后仍保留原计时", () => {
  const timer = startTimer(at("2026-11-07T15:00"), "left", "b1");
  assert.equal(timerDomain.careReminderState(timer, [], syncFresh, at("2026-11-07T15:59:59")).feeding, null);
  const paused = pauseTimer(timer, at("2026-11-07T15:10"));
  const snapshot = structuredClone(paused);
  const result = timerDomain.careReminderState(paused, [], syncFresh, at("2026-11-07T16:00"));
  assert.deepEqual(result.feeding, paused);
  assert.deepEqual(paused, snapshot);
  assert.equal(elapsedSeconds(paused, at("2026-11-07T16:00")), 600);
  assert.equal(timerDomain.careReminderState(null, [], syncFresh, at("2026-11-07T16:00")).feeding, null);
});

test("长睡眠只提示未闭合的最近睡着记录，忽略未来、已醒和已补时长", () => {
  const now = at("2026-11-07T16:00");
  const asleep = sleepingEntry("asleep", "2026-11-07T13:00");
  const future = sleepingEntry("future", "2026-11-08T13:00", "awake");
  assert.equal(timerDomain.careReminderState(null, [asleep, future], syncFresh, now).sleep?.id, "asleep");
  assert.equal(timerDomain.careReminderState(null, [sleepingEntry("short", "2026-11-07T13:01")], syncFresh, now).sleep, null);
  assert.equal(timerDomain.careReminderState(null, [asleep, sleepingEntry("awake", "2026-11-07T15:00", "awake")], syncFresh, now).sleep, null);
  const duration = sleepingEntry("duration", "2026-11-07T15:00");
  duration.care!.durationMinutes = 30;
  assert.equal(timerDomain.careReminderState(null, [asleep, duration], syncFresh, now).sleep, null);
  assert.equal(timerDomain.careReminderState(null, [sleepingEntry("old", "2026-11-05T13:00")], syncFresh, now).sleep?.id, "old");
});

test("睡眠提醒遇到旧同步、失败或暂停时要求先同步，本机亲喂不受影响", () => {
  const now = at("2026-11-07T16:00");
  const asleep = sleepingEntry("asleep", "2026-11-07T12:00");
  const feeding = startTimer(at("2026-11-07T14:00"));
  for (const state of [
    { ...syncFresh, lastAt: "2026-11-07T15:44:59" },
    { ...syncFresh, lastAt: "" },
    { ...syncFresh, lastAt: "2026-11-07T16:01:00" },
    { ...syncFresh, error: "离线" },
    { ...syncFresh, enabled: false },
  ]) {
    const result = timerDomain.careReminderState(feeding, [asleep], state, now);
    assert.equal(result.needsSync, true);
    assert.equal(result.feeding, feeding);
    assert.equal(result.sleep, asleep);
  }
  assert.equal(timerDomain.careReminderState(null, [asleep], { ...syncFresh, lastAt: "2026-11-07T15:45:00" }, now).needsSync, false);
  assert.equal(timerDomain.careReminderState(null, [asleep], { ...syncFresh, configured: false, enabled: false, lastAt: "" }, now).needsSync, false);
  assert.equal(timerDomain.careReminderState(null, [], { ...syncFresh, lastAt: "" }, now).needsSync, false);
});

test("损坏或缺失的计时状态一律当作没有计时", () => {
  assert.equal(parseActiveTimer(null), null);
  assert.equal(parseActiveTimer(""), null);
  assert.equal(parseActiveTimer("{"), null);
  assert.equal(parseActiveTimer("[]"), null);
  assert.equal(parseActiveTimer(JSON.stringify({ kind: "nap" })), null);
  assert.equal(
    parseActiveTimer(
      JSON.stringify({
        kind: "sleep",
        startedAt: "2026-11-07T14:00",
        segmentAt: "2026-11-07T14:00",
      }),
    ),
    null,
    "旧版残留的 sleep 计时安全忽略",
  );
  assert.equal(
    parseActiveTimer(
      JSON.stringify({
        kind: "feeding",
        startedAt: "2026-11-07T14:00",
        segmentAt: "2026-11-07T14:00",
      }),
    ),
    null,
    "亲喂缺少侧别",
  );
  assert.equal(
    parseActiveTimer(
      JSON.stringify({
        kind: "feeding",
        side: "left",
        startedAt: "2026-11-07T14:00",
        segmentAt: "2026-11-07T13:00",
      }),
    ),
    null,
    "当前段早于开始时间",
  );
  assert.equal(
    parseActiveTimer(
      JSON.stringify({
        kind: "feeding",
        side: "left",
        babyId: "",
        startedAt: "2026-11-07T14:00",
        segmentAt: "2026-11-07T14:00",
      }),
    ),
    null,
    "空的 babyId 视为损坏状态",
  );
});

test("计时状态带 babyId，写入后原样恢复", () => {
  const timer = startTimer(at("2026-11-07T14:00"), "right", "baby-2");
  assert.equal(timer.kind, "feeding");
  assert.equal(timer.babyId, "baby-2");
  assert.equal(timer.side, "right");
  assert.deepEqual(parseActiveTimer(JSON.stringify(timer)), timer);
  const legacy = startTimer(at("2026-11-07T22:10"));
  assert.equal(legacy.babyId, undefined);
  assert.deepEqual(parseActiveTimer(JSON.stringify(legacy)), legacy);
});

test("多个宝宝的计时并存；旧单对象格式与旧 sleep 计时兼容", () => {
  const first = startTimer(at("2026-11-07T14:00"), "left", "b1");
  const second = startTimer(at("2026-11-07T15:00"), "right", "b2");
  const timers = parseActiveTimers(JSON.stringify([first, second]));
  assert.equal(timers.length, 2);
  assert.deepEqual(timers.map((item) => item.babyId), ["b1", "b2"]);
  assert.deepEqual(parseActiveTimers(JSON.stringify(first)), [first]);
  assert.deepEqual(
    parseActiveTimers(
      JSON.stringify([
        { kind: "sleep", startedAt: "2026-11-07T14:00", segmentAt: "2026-11-07T14:00" },
        first,
      ]),
    ),
    [first],
    "旧版睡眠计时被丢掉，不影响亲喂计时",
  );
  assert.deepEqual(
    parseActiveTimers(JSON.stringify([first, { ...first, side: "right" }])).map(
      (item) => item.side,
    ),
    ["right"],
    "同一宝宝只保留最后一条",
  );
  assert.deepEqual(parseActiveTimers(null), []);
  assert.deepEqual(parseActiveTimers("{"), []);
  const legacy = parseActiveTimers(JSON.stringify(second) + JSON.stringify(first));
  assert.deepEqual(legacy, [], "坏 JSON 不产生计时");
});

test("亲喂计时按侧累计，换边后继续计时", () => {
  const timer = startTimer(at("2026-11-07T14:00"), "left");
  assert.equal(elapsedSeconds(timer, at("2026-11-07T14:15")), 900);
  assert.deepEqual(feedingSideMinutes(timer, at("2026-11-07T14:15")), {
    left: 15,
    right: 0,
  });

  const switched = switchTimerSide(timer, "right", at("2026-11-07T14:15"));
  assert.equal(switched.side, "right");
  assert.equal(switched.segmentAt, "2026-11-07T14:15");
  assert.equal(
    elapsedSeconds(switched, at("2026-11-07T14:18")),
    180,
    "换边后只算这一段的秒数",
  );
  assert.deepEqual(feedingSideMinutes(switched, at("2026-11-07T14:18")), {
    left: 15,
    right: 3,
  });
  // 同一侧再点一次不重置计时。
  assert.equal(switchTimerSide(switched, "right", at("2026-11-07T14:20")), switched);
});

test("结束亲喂计时生成两侧分钟数，记录时间为开始那一刻", () => {
  const timer = startTimer(at("2026-11-07T14:00"), "left", "b1");
  const draft = timerDraft(timer, at("2026-11-07T14:15"));
  assert.equal(draft.kind, "feeding");
  assert.equal(draft.capturedAt, "2026-11-07T14:00");
  assert.equal(draft.feedingMethod, "breast");
  assert.equal(draft.breastSide, "left");
  assert.equal(draft.leftMinutes, 15);
  assert.equal(draft.rightMinutes, undefined);
  assert.equal(draft.needsTimeConfirmation, false);
  assert.match(draft.sourceText, /左 15 分/);

  const both = timerDraft(
    switchTimerSide(timer, "right", at("2026-11-07T14:15")),
    at("2026-11-07T14:20"),
  );
  assert.equal(both.breastSide, "both");
  assert.equal(both.leftMinutes, 15);
  assert.equal(both.rightMinutes, 5);
});

test("不足一分钟和时钟回拨都按 1 分钟记，不会生成 0", () => {
  const timer = startTimer(at("2026-11-07T14:00"), "left");
  assert.equal(timerDraft(timer, at("2026-11-07T14:00:20")).leftMinutes, 1);
  assert.equal(elapsedSeconds(timer, at("2026-11-07T13:00")), 0);
  const draft = timerDraft(timer, at("2026-11-07T13:59"));
  assert.equal(draft.leftMinutes, 1);
});

test("当前分钟的任意秒开始计时，都从 00:00 起算", () => {
  const started = at("2026-11-07T14:18:32");
  const timer = startTimer(started, "left", "b1");
  // 记录时间仍按分钟，但计时起点精确到毫秒。
  assert.equal(timer.segmentAt, "2026-11-07T14:18");
  assert.equal(elapsedSeconds(timer, started), 0);
  assert.equal(formatClock(elapsedSeconds(timer, started)), "00:00");
  assert.equal(elapsedSeconds(timer, at("2026-11-07T14:18:33")), 1);

  // 写入再读出不会跳到 32 秒，换边后同样从 0 开始。
  const restored = parseActiveTimer(JSON.stringify(timer))!;
  assert.equal(elapsedSeconds(restored, at("2026-11-07T14:19:02")), 30);
  const switched = switchTimerSide(restored, "right", at("2026-11-07T14:20:45"));
  assert.equal(elapsedSeconds(switched, at("2026-11-07T14:20:45")), 0);
  assert.equal(
    formatClock(elapsedSeconds(switched, at("2026-11-07T14:20:46"))),
    "00:01",
  );
});

test("旧计时状态仍可恢复，损坏的精确起点被忽略", () => {
  const legacy = {
    kind: "feeding",
    startedAt: "2026-11-07T14:18",
    segmentAt: "2026-11-07T14:18",
    side: "left",
  };
  const timer = parseActiveTimer(JSON.stringify(legacy))!;
  assert.equal(timer.segmentStartedMs, undefined);
  assert.equal(elapsedSeconds(timer, at("2026-11-07T14:19:00")), 60);
  const broken = parseActiveTimer(
    JSON.stringify({ ...legacy, segmentStartedMs: "oops" }),
  )!;
  assert.equal(broken.segmentStartedMs, undefined);
});

test("计时显示格式", () => {
  assert.equal(formatClock(0), "00:00");
  assert.equal(formatClock(75), "01:15");
  assert.equal(formatClock(3735), "1:02:15");
});

test("亲喂计时支持暂停与恢复、持久化恢复、暂停态换边与直接生成草稿", () => {
  const started = startTimer(at("2026-11-07T14:00:00"), "left", "b1");
  assert.equal(isTimerPaused(started), false);

  const paused = pauseTimer(started, at("2026-11-07T14:05:30"));
  assert.equal(isTimerPaused(paused), true);
  assert.equal(elapsedSeconds(paused, at("2026-11-07T14:20:00")), 330);

  const restored = parseActiveTimer(JSON.stringify(paused))!;
  assert.equal(isTimerPaused(restored), true);
  assert.equal(elapsedSeconds(restored, at("2026-11-07T14:25:00")), 330);

  const resumed = resumeTimer(restored, at("2026-11-07T14:25:00"));
  assert.equal(isTimerPaused(resumed), false);
  assert.equal(elapsedSeconds(resumed, at("2026-11-07T14:26:30")), 420);

  const switchedFromPause = switchTimerSide(paused, "right", at("2026-11-07T14:15:00"));
  assert.equal(isTimerPaused(switchedFromPause), false);
  assert.equal(switchedFromPause.side, "right");
  assert.deepEqual(feedingSideMinutes(switchedFromPause, at("2026-11-07T14:18:00")), {
    left: 6,
    right: 3,
  });

  const draftFromPause = timerDraft(paused, at("2026-11-07T14:20:00"));
  assert.equal(draftFromPause.leftMinutes, 6);
  assert.equal(draftFromPause.rightMinutes, undefined);
});
