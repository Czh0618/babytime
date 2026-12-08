import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canParseVoiceTranscript,
  canSaveVoiceDraftList,
  canStartVoiceRecording,
  initialVoiceSessionState,
  transitionVoiceSession,
} from "../src/domain/voice-session.ts";
import {
  initialAssistantChannel,
  isAssistantBusy,
  isCloudChannelVisible,
  transitionAssistantChannel,
} from "../src/domain/assistant-state.ts";
import { createBrowserSpeech, type SpeechRecognitionLike } from "../src/lib/browser-speech.ts";
import { deriveSleepSegments } from "../src/domain/sleep.ts";
import { feedingSideMinutes, startTimer, switchTimerSide } from "../src/domain/timer.ts";
import { executeAgentTool } from "../src/domain/agent-tools.ts";
import { openStore } from "../server/sync.ts";
import { openBotStore } from "../server/bot/store.ts";
import { handleBotChat } from "../server/bot/runtime.ts";
import {
  canTransitionBotAction,
  cancelBotAction,
  confirmBotAction,
  undoBotAction,
  type BotPushFn,
} from "../server/bot/actions.ts";
import { runProactiveTick } from "../server/bot/proactive.ts";
import type { GrowthEntry } from "../src/types.ts";

test("VoiceSession 状态机：消除切后台死锁与 AI 解析期间重入录音的不可能状态", () => {
  let state = initialVoiceSessionState();
  assert.equal(state.phase, "idle");
  assert.equal(canStartVoiceRecording(state, true, false), true);

  state = transitionVoiceSession(state, { type: "REQUEST_MIC" });
  assert.equal(state.phase, "requesting_mic");
  assert.equal(canStartVoiceRecording(state, true, false), false);
  assert.equal(canParseVoiceTranscript(state, "刚喝了90ml奶", false), false);

  state = transitionVoiceSession(state, { type: "SPEECH_LISTENING" });
  assert.equal(state.phase, "listening");

  state = transitionVoiceSession(state, { type: "PAGE_HIDDEN" });
  assert.equal(state.phase, "idle");
  assert.equal(state.hasStoppedOnce, true);
  assert.equal(canStartVoiceRecording(state, true, false), true);
  assert.equal(canParseVoiceTranscript(state, "刚喝了90ml奶", false), true);
  assert.equal(canSaveVoiceDraftList(state, true, false), true);

  state = transitionVoiceSession(state, { type: "START_AI_PARSE" });
  assert.equal(state.phase, "parsing_ai");
  assert.equal(canStartVoiceRecording(state, true, false), false);
  assert.equal(canParseVoiceTranscript(state, "刚喝了90ml奶", false), false);
  assert.equal(canSaveVoiceDraftList(state, true, false), false);

  state = transitionVoiceSession(state, { type: "FINISH_AI_PARSE" });
  assert.equal(state.phase, "idle");
  assert.equal(canStartVoiceRecording(state, true, false), true);
});

test("VoiceSession 只在显式保存的收尾阶段保留保存意图", () => {
  const requesting = transitionVoiceSession(initialVoiceSessionState(), { type: "REQUEST_MIC" });
  const listening = transitionVoiceSession(requesting, { type: "SPEECH_LISTENING" });
  const stopping = transitionVoiceSession(listening, { type: "REQUEST_STOP", saveOnStop: true });
  assert.deepEqual(stopping, { phase: "stopping", hasStoppedOnce: false, saveOnStop: true });
  assert.equal(canParseVoiceTranscript(stopping, "刚喝了90ml奶", false), false);
  assert.equal(transitionVoiceSession(stopping, { type: "REQUEST_STOP", saveOnStop: false }), stopping);

  for (const type of ["SPEECH_STOPPED", "ABORT_MIC", "PAGE_HIDDEN"] as const) {
    const idle = transitionVoiceSession(stopping, { type });
    assert.equal(idle.phase, "idle");
    assert.equal("saveOnStop" in idle, false);
  }
});

test("BrowserSpeech 状态机：abort 只发一次 stopped，draining 期间重录自动清理前序会话", () => {
  const states: string[] = [];
  let abortCalls = 0;
  let startCalls = 0;
  let instance: SpeechRecognitionLike | undefined;

  class MockSpeech implements SpeechRecognitionLike {
    lang = "";
    continuous = false;
    interimResults = false;
    maxAlternatives = 0;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onresult = null;
    onerror = null;
    constructor() {
      instance = this;
    }
    start() {
      startCalls++;
      this.onstart?.();
    }
    stop() {}
    abort() {
      abortCalls++;
      this.onend?.();
    }
  }

  const speech = createBrowserSpeech(
    {
      onText: () => {},
      onState: (next) => states.push(next),
      onError: () => {},
    },
    MockSpeech,
  )!;

  speech.start();
  assert.deepEqual(states, ["listening"]);
  speech.abort();
  instance?.onend?.();
  assert.deepEqual(states, ["listening", "stopped"]);

  speech.start();
  speech.stop();
  speech.start();
  assert.equal(startCalls, 3);
  assert.equal(abortCalls, 2);
  assert.equal(states.at(-1), "listening");
});

test("AssistantChannel 状态机：开启同步时直接进入 probing，瞬断进入 degraded 而不退回本地吞对话", () => {
  let state = initialAssistantChannel(true);
  assert.equal(state.mode, "probing_cloud");
  assert.equal(isCloudChannelVisible(state), false);
  assert.equal(isAssistantBusy(state, { kind: "idle" }), true);

  state = transitionAssistantChannel(state, { type: "PROBE_SUCCEEDED", clientModelSupported: true });
  assert.deepEqual(state, { mode: "cloud_ready", clientModelSupported: true });
  assert.equal(isCloudChannelVisible(state), true);
  assert.equal(isAssistantBusy(state, { kind: "idle" }), false);
  for (const operation of ["archive", "restore", "delete"] as const) {
    assert.equal(isAssistantBusy(state, { kind: "managing_messages", operation }), true);
  }

  state = transitionAssistantChannel(state, { type: "PROBE_FAILED", reason: "网络中断" });
  assert.deepEqual(state, { mode: "cloud_degraded", clientModelSupported: true, reason: "网络中断" });
  assert.equal(isCloudChannelVisible(state), true);

  const fallback = transitionAssistantChannel(initialAssistantChannel(true), {
    type: "PROBE_UNSUPPORTED",
  });
  assert.deepEqual(fallback, { mode: "local" });
});

test("睡眠配对与亲喂换边精度：跨两天忘关的入睡不与新醒来拼成超长段，短间隔换边不吞秒数", () => {
  const mkSleep = (id: string, capturedAt: string, sleepState: "asleep" | "awake"): GrowthEntry => ({
    id,
    title: "睡眠",
    note: "",
    capturedAt,
    tag: "睡眠",
    favorite: false,
    milestone: false,
    care: { kind: "sleep", sleepState, sourceText: sleepState },
  });
  const segments = deriveSleepSegments([
    mkSleep("s1", "2026-11-01T20:00", "asleep"),
    mkSleep("w1", "2026-11-03T08:00", "awake"),
  ]);
  assert.deepEqual(segments, []);

  let timer = startTimer(new Date("2026-11-07T14:00:00"), "left", "b1");
  timer = switchTimerSide(timer, "right", new Date("2026-11-07T14:00:25"));
  timer = switchTimerSide(timer, "left", new Date("2026-11-07T14:00:50"));
  const mins = feedingSideMinutes(timer, new Date("2026-11-07T14:01:15"));
  assert.equal(mins.left, 1);
});

test("Bot 内核与 Action 状态机：多轮参数纠错不中毒、复合意图不丢分析、动作跃迁同步气泡正文、追问可见主动提醒", async (t) => {
  const now = new Date(2026, 10, 29, 9, 30);
  const store = openStore(":memory:", () => now.getTime());
  t.after(() => store.close());
  const botStore = openBotStore(store.db, () => now.getTime());
  store.push({
    deviceId: "app-1",
    records: [],
    singletons: { profiles: [{ id: "b1", name: "小满", birthDate: "2026-07-13" }] },
  });
  const pushRecords: BotPushFn = (records) => store.push({ deviceId: "babytime-bot", records });

  assert.equal(canTransitionBotAction("pending", "confirm"), true);
  assert.equal(canTransitionBotAction("pending", "undo"), false);
  assert.equal(canTransitionBotAction("applied", "undo"), true);
  assert.equal(canTransitionBotAction("cancelled", "confirm"), false);

  let step = 0;
  const selfHealingTurn = await handleBotChat(
    { babyId: "b1", text: "刚喝了100毫升配方奶，顺便看看今天汇总", now },
    {
      botStore,
      loadData: store.botData,
      pushRecords,
      chat: async () => {
        step++;
        if (step === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "bad-1",
                type: "function",
                function: {
                  name: "create_care_record",
                  arguments: JSON.stringify({ kind: "feeding", at: "invalid-date" }),
                },
              },
            ],
          };
        }
        if (step === 2) {
          return {
            content: "",
            toolCalls: [
              {
                id: "ok-1",
                type: "function",
                function: {
                  name: "create_care_record",
                  arguments: JSON.stringify({
                    kind: "feeding",
                    fields: { amountMl: 100, feedingMethod: "bottle-formula" },
                  }),
                },
              },
              {
                id: "stat-1",
                type: "function",
                function: { name: "daily_stats", arguments: JSON.stringify({ days: 1 }) },
              },
            ],
          };
        }
        return {
          content: "[stat] 今日摄入 | 100 ml\n今天目前一共记下 1 次喂奶，共 100 ml。",
          toolCalls: [],
        };
      },
    },
  );
  assert.equal(selfHealingTurn.assistantMessage.action?.status, "applied");
  assert.match(selfHealingTurn.assistantMessage.content, /已记下/);
  assert.match(selfHealingTurn.assistantMessage.content, /100 ml/);
  assert.equal(store.botData().entries.length, 1);

  const pendingTurn = await handleBotChat(
    { babyId: "b1", text: "刚测体温38.5度", now },
    { botStore, loadData: store.botData, pushRecords },
  );
  const actionId = pendingTurn.assistantMessage.action!.id;
  const confirmed = confirmBotAction(actionId, { botStore, loadData: store.botData, pushRecords, now });
  assert.equal(confirmed.ok, true);
  assert.equal(botStore.getMessage(pendingTurn.assistantMessage.id)?.content, "已记下");
  assert.equal(botStore.getMessage(pendingTurn.assistantMessage.id)?.cards.length, 1);

  const cancelledTurn = await handleBotChat(
    { babyId: "b1", text: "刚测体温37.8度", now },
    { botStore, loadData: store.botData, pushRecords },
  );
  assert.equal(cancelBotAction(cancelledTurn.assistantMessage.action!.id, botStore).ok, true);
  assert.equal(botStore.getMessage(cancelledTurn.assistantMessage.id)?.content, "已取消，没有保存。");

  const undoRes = undoBotAction(actionId, { botStore, loadData: store.botData, pushRecords, now });
  assert.equal(undoRes.ok, true);
  assert.equal(botStore.getMessage(pendingTurn.assistantMessage.id)?.content, "已撤销，没有保存。");

  const morningPreview = await runProactiveTick(
    { botStore, loadData: store.botData },
    new Date(2026, 10, 29, 10, 0),
    { babyId: "b1", force: true, ignoreQuietHours: true },
  );
  assert.ok(morningPreview.some((m) => m.meta.ruleKind === "daily_digest"));

  const eveningScheduled = await runProactiveTick(
    { botStore, loadData: store.botData },
    new Date(2026, 10, 29, 21, 5),
  );
  assert.ok(eveningScheduled.some((m) => m.meta.ruleKind === "daily_digest"));

  let seenMessages: Array<{ role: string; content: string }> = [];
  await handleBotChat(
    { babyId: "b1", text: "关于刚才的提醒，今天喝了几次？", now: new Date(2026, 10, 29, 21, 10) },
    {
      botStore,
      loadData: store.botData,
      pushRecords,
      chat: async (msgs) => {
        seenMessages = msgs;
        return { content: "今天共喂奶 1 次。", toolCalls: [] };
      },
    },
  );
  assert.ok(seenMessages.some((m) => m.content.includes("100 ml")));
  assert.ok(seenMessages.some((m) => m.content.includes("[操作状态：")));
});

test("工具层 AX 契约：非法日期显式报错，超 31 天跨度标记 clampedFrom", () => {
  const now = new Date("2026-11-25T15:30:00");
  const badDate = executeAgentTool("query_records", { kind: "feeding", from: "2026/11/01" }, { entries: [], now });
  assert.equal(badDate.failed, true);
  assert.match(badDate.result, /YYYY-MM-DD/);

  const clamped = executeAgentTool("query_records", { kind: "feeding", from: "2026-01-01" }, { entries: [], now });
  assert.equal(clamped.failed, undefined);
  assert.equal(JSON.parse(clamped.result).clampedFrom, true);
});
