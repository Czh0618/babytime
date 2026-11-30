import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../server/sync.ts";
import { openBotStore } from "../server/bot/store.ts";
import { handleBotChat, isMedicalAdviceQuestion } from "../server/bot/runtime.ts";
import { cancelBotAction, confirmBotAction, undoBotAction, type BotPushFn } from "../server/bot/actions.ts";
import type { BotChatFn } from "../server/bot/types.ts";
import type { ChatMessage, ChatReply, ChatTool } from "../src/domain/agent.ts";

const NOW = new Date(2026, 10, 29, 14, 30);

function toolCall(name: string, args: Record<string, unknown>, id = name) {
  return { id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } };
}

function setup() {
  const store = openStore(":memory:", () => NOW.getTime());
  const botStore = openBotStore(store.db, () => NOW.getTime());
  store.push({
    deviceId: "app-1",
    records: [
      {
        kind: "entry",
        id: "e-feed-1",
        payload: {
          id: "e-feed-1",
          babyId: "b1",
          title: "配方奶 90 ml",
          note: "胃口不错",
          capturedAt: "2026-11-29T10:00",
          tag: "喂奶",
          milestone: false,
          favorite: false,
          care: { kind: "feeding", feedingMethod: "bottle-formula", amountMl: 90, sourceText: "10点喝了90" },
        },
      },
      {
        kind: "entry",
        id: "e-temp-1",
        payload: {
          id: "e-temp-1",
          babyId: "b1",
          title: "体温 38.2℃",
          note: "精神还行",
          capturedAt: "2026-11-29T09:00",
          tag: "体温",
          milestone: false,
          favorite: false,
          care: { kind: "temperature", temperatureC: 38.2, site: "ear", sourceText: "耳温38.2" },
        },
      },
      {
        kind: "entry",
        id: "e-meas-1",
        payload: {
          id: "e-meas-1",
          babyId: "b1",
          title: "生长测量",
          note: "",
          capturedAt: "2026-11-20T10:00",
          tag: "测量",
          milestone: false,
          favorite: false,
          care: { kind: "measurement", weightKg: 7.2, heightCm: 65, sourceText: "体重7.2身高65" },
        },
      },
    ],
    singletons: {
      profiles: [{ id: "b1", name: "小满", birthDate: "2026-07-13", sex: "female" }],
    },
  });
  const pushRecords: BotPushFn = (records) =>
    store.push({ deviceId: "babytime-bot", records });
  return { store, botStore, pushRecords };
}

test("医疗诊断与剂量推荐严格拦截，事实记录与历史查询放行", () => {
  assert.equal(isMedicalAdviceQuestion("发烧38.5怎么办，要吃多少美林"), true);
  assert.equal(isMedicalAdviceQuestion("宝宝是不是肺炎需要去医院吗"), true);
  assert.equal(isMedicalAdviceQuestion("身高发育落后吗"), true);

  assert.equal(isMedicalAdviceQuestion("发烧38度5喂了美林2.5ml"), false);
  assert.equal(isMedicalAdviceQuestion("今天体温最高多少度"), false);
  assert.equal(isMedicalAdviceQuestion("上次喂奶几点"), false);
});

test("模型在提出记账后出错时，记录和对话均不留下半成品", async (t) => {
  const { store, botStore, pushRecords } = setup();
  t.after(() => store.close());
  let rounds = 0;
  await assert.rejects(
    handleBotChat(
      { babyId: "b1", text: "刚喝了80毫升奶", now: NOW },
      {
        botStore,
        loadData: store.botData,
        pushRecords,
        chat: async () => {
          if (++rounds > 1) throw new Error("模型掉线");
          return { content: "", toolCalls: [toolCall("create_care_record", {
            kind: "feeding", fields: { amountMl: 80, feedingMethod: "bottle-formula" },
          })] };
        },
      },
    ),
    /模型掉线/,
  );
  assert.equal(store.botData().entries.length, 3);
  assert.deepEqual(botStore.listMessages("b1"), []);
});

test("记账写入中途出错时，撤回本轮已写的记录和消息", async (t) => {
  const { store, botStore, pushRecords } = setup();
  t.after(() => store.close());
  await assert.rejects(handleBotChat(
    { babyId: "b1", text: "刚喝了80毫升奶", now: NOW },
    {
      botStore,
      loadData: store.botData,
      pushRecords(records) {
        pushRecords(records);
        throw new Error("写入中断");
      },
    },
  ), /写入中断/);
  assert.equal(store.botData().entries.length, 3);
  assert.deepEqual(botStore.listMessages("b1"), []);
});

test("模型没有完成整理，或批次里有无效记录时整批保留为未保存", async (t) => {
  const { store, botStore, pushRecords } = setup();
  t.after(() => store.close());
  const createFeeding = toolCall("create_care_record", {
    kind: "feeding", fields: { amountMl: 80, feedingMethod: "bottle-formula" },
  }, "feeding");
  const invalid = toolCall("create_care_record", { kind: "diaper", fields: { diaper: "无效状态" } }, "diaper");
  const input = { babyId: "b1", text: "刚喝了80毫升奶，也换了尿布", now: NOW };
  const deps = { botStore, loadData: store.botData, pushRecords };
  const unfinished = await handleBotChat(input, {
    ...deps,
    chat: async () => ({ content: "", toolCalls: [createFeeding] }),
  });
  const invalidBatch = await handleBotChat(input, {
    ...deps,
    chat: async (messages) => messages.at(-1)?.role === "tool"
      ? { content: "", toolCalls: [] }
      : { content: "", toolCalls: [createFeeding, invalid] },
  });
  for (const reply of [unfinished, invalidBatch]) {
    assert.match(reply.assistantMessage.content, /整批尚未保存/);
    assert.equal(reply.assistantMessage.actionId, null);
  }
  assert.equal(store.botData().entries.length, 3);
});

test("本机规则和模型都能保存并一次撤销同轮的多条照护记录", async (t) => {
  const model: BotChatFn = async (messages) => messages.at(-1)?.role === "tool"
    ? { content: "已记下两条", toolCalls: [] }
    : {
        content: "",
        toolCalls: [
          toolCall("create_care_record", { kind: "feeding", fields: { amountMl: 80, feedingMethod: "bottle-formula" } }, "feeding"),
          toolCall("create_care_record", { kind: "diaper", fields: { diaper: "changed" } }, "diaper"),
        ],
      };
  for (const chat of [undefined, model]) {
    const { store, botStore, pushRecords } = setup();
    t.after(() => store.close());
    const deps = { botStore, loadData: store.botData, pushRecords, now: NOW };
    const turn = await handleBotChat(
      { babyId: "b1", text: "刚刚喝奶80毫升，又换了尿布", now: NOW },
      { ...deps, chat },
    );
    assert.equal(turn.assistantMessage.action?.status, "applied");
    assert.deepEqual(turn.assistantMessage.cards.map(({ kind }) => kind), ["feeding", "diaper"]);
    assert.equal(store.botData().entries.length, 5);
    assert.equal(undoBotAction(turn.assistantMessage.action!.id, deps).ok, true);
    assert.equal(store.botData().entries.length, 3);
  }
});

test("含接种的批次整体等待确认，保存与撤销同步健康日程", async (t) => {
  const { store, botStore, pushRecords } = setup();
  t.after(() => store.close());
  const deps = { botStore, loadData: store.botData, pushRecords, now: NOW };
  const turn = await handleBotChat(
    { babyId: "b1", text: "刚刚喝奶80毫升，又打了百白破疫苗", now: NOW },
    deps,
  );
  const action = turn.assistantMessage.action!;
  assert.equal(action.status, "pending");
  assert.match(turn.assistantMessage.content, /80 ml/);
  assert.match(turn.assistantMessage.content, /百白破/);
  assert.equal(store.botData().entries.length, 3);
  assert.deepEqual(store.botData().vaccinations, []);

  assert.equal(confirmBotAction(action.id, deps).ok, true);
  const saved = store.botData();
  assert.equal(saved.entries.length, 5);
  const entry = saved.entries.find(({ care }) => care?.kind === "vaccination");
  const [vaccination] = saved.vaccinations;
  assert.ok(vaccination?.inputId);
  assert.equal(entry?.care?.inputId, vaccination.inputId);
  assert.deepEqual(
    { babyId: vaccination.babyId, dose: vaccination.dose, date: vaccination.date },
    { babyId: "b1", dose: 1, date: "2026-11-29" },
  );
  assert.equal(undoBotAction(action.id, deps).ok, true);
  assert.equal(store.botData().entries.length, 3);
  assert.deepEqual(store.botData().vaccinations, []);
});

test("家人改过或删除记录后，确认与撤销保留各自的原状态", async (t) => {
  const { store, botStore, pushRecords } = setup();
  t.after(() => store.close());
  const deps = { botStore, loadData: store.botData, pushRecords, now: NOW };
  const draft = (amountMl = 110) => handleBotChat({ babyId: "b1", text: `把喂奶量改成${amountMl}`, now: NOW }, {
    ...deps,
    chat: async (messages) => ({
      content: "",
      toolCalls: messages.at(-1)?.role === "tool"
        ? [toolCall("update_care_record", { ref: "r1", fields: { amountMl } })]
        : [toolCall("query_records", { kind: "feeding" })],
    }),
  });
  const doFamilyEdit = (note: string) => {
    const entry = store.botData().entries.find(({ id }) => id === "e-feed-1")!;
    store.push({ deviceId: "另一台设备", records: [
      { kind: "entry", id: entry.id, payload: { ...entry, note } },
    ] });
  };

  const first = (await draft()).assistantMessage.action!;
  doFamilyEdit("家人补记");
  const stale = confirmBotAction(first.id, deps);
  assert.equal(!stale.ok && stale.status, 409);
  assert.equal(botStore.getAction(first.id)?.status, "pending");
  assert.equal(store.botData().entries.find(({ id }) => id === "e-feed-1")?.note, "家人补记");

  const second = (await draft()).assistantMessage.action!;
  assert.equal(confirmBotAction(second.id, deps).ok, true);
  doFamilyEdit("确认后补记");
  const undo = undoBotAction(second.id, deps);
  assert.equal(!undo.ok && undo.status, 409);
  assert.equal(botStore.getAction(second.id)?.status, "applied");
  assert.equal(store.botData().entries.find(({ id }) => id === "e-feed-1")?.note, "确认后补记");

  const third = (await draft(120)).assistantMessage.action!;
  store.push({ deviceId: "另一台设备", records: [{ kind: "entry", id: "e-feed-1", deleted: true }] });
  const deleted = confirmBotAction(third.id, deps);
  assert.equal(!deleted.ok && deleted.status, 409);
  assert.equal(botStore.getAction(third.id)?.status, "pending");
});

test("升级前只含单条快照的已确认修改仍可撤销", (t) => {
  const { store, botStore, pushRecords } = setup();
  t.after(() => store.close());
  const before = store.botData().entries.find(({ id }) => id === "e-feed-1")!;
  const draft = {
    ...before,
    note: "改过的内容",
    updatedAt: NOW.toISOString(),
    deviceId: "babytime-bot",
  };
  const confirmed = { ...draft, updatedAt: new Date(NOW.getTime() + 1000).toISOString() };
  pushRecords([{ kind: "entry", id: before.id, payload: { ...confirmed } }]);
  const action = botStore.createAction({
    messageId: "old-message",
    babyId: "b1",
    status: "applied",
    actionKind: "update",
    targetId: before.id,
    beforeJson: JSON.stringify(before),
    afterJson: JSON.stringify(draft),
    summary: "修改记录",
  });
  assert.equal(undoBotAction(action.id, { botStore, loadData: store.botData, pushRecords, now: NOW }).ok, true);
  assert.equal(store.botData().entries.find(({ id }) => id === before.id)?.note, before.note);
});

test("未配 LLM 时：本机直答、显式记忆、低风险直接写库并可撤销、高风险必须先确认", async () => {
  const { store, botStore, pushRecords } = setup();

  const medRes = await handleBotChat(
    { babyId: "b1", text: "发烧38度5要吃多少美林？", now: NOW },
    { botStore, loadData: store.botData, pushRecords },
  );
  assert.match(medRes.assistantMessage.content, /请咨询医生/);

  const memRes = await handleBotChat(
    { babyId: "b1", text: "记住：平时喝爱他美三段", now: NOW },
    { botStore, loadData: store.botData, pushRecords },
  );
  assert.match(memRes.assistantMessage.content, /已记住：平时喝爱他美三段/);
  assert.equal(botStore.listMemories("b1").length, 1);

  const localRes = await handleBotChat(
    { babyId: "b1", text: "上次喂奶几点", now: NOW },
    { botStore, loadData: store.botData, pushRecords },
  );
  assert.match(localRes.assistantMessage.content, /10:00/);
  assert.equal(localRes.assistantMessage.meta.local, true);

  const directWrite = await handleBotChat(
    { babyId: "b1", text: "刚喝了120奶粉", now: NOW },
    { botStore, loadData: store.botData, pushRecords },
  );
  assert.equal(directWrite.assistantMessage.action?.status, "applied");
  assert.ok(directWrite.syncNow);
  assert.equal(store.botData().entries.some((e) => e.care?.amountMl === 120), true);

  const undoRes = undoBotAction(directWrite.assistantMessage.action!.id, { botStore, loadData: store.botData, pushRecords, now: NOW });
  assert.equal(undoRes.ok, true);
  assert.equal(store.botData().entries.some((e) => e.care?.amountMl === 120), false);

  const sensitiveWrite = await handleBotChat(
    { babyId: "b1", text: "刚才量体温38.5度", now: NOW },
    { botStore, loadData: store.botData, pushRecords },
  );
  assert.match(sensitiveWrite.assistantMessage.content, /确认一下再保存/);
  assert.equal(sensitiveWrite.assistantMessage.action?.status, "pending");
  assert.equal(store.botData().entries.filter((e) => e.care?.kind === "temperature").length, 1);

  const confirmed = confirmBotAction(sensitiveWrite.assistantMessage.action!.id, {
    botStore,
    loadData: store.botData,
    pushRecords,
    now: NOW,
  });
  assert.equal(confirmed.ok, true);
  assert.equal(store.botData().entries.filter((e) => e.care?.kind === "temperature").length, 2);
  store.close();
});

test("配置假 LLM：支持全档案查询、生长/健康查询、记忆注入、修改与删除二次确认及恢复", async () => {
  const { store, botStore, pushRecords } = setup();
  botStore.insertMemory({
    scope: "baby",
    babyId: "b1",
    category: "preference",
    content: "配方奶品牌为启赋",
  });

  let capturedSystem = "";
  let round = 0;
  const fakeChat = async (messages: ChatMessage[], tools: ChatTool[]): Promise<ChatReply> => {
    capturedSystem = messages[0]!.content;
    round++;
    if (round === 1) {
      assert.ok(tools.some((t) => t.function.name === "get_health_schedule"));
      return {
        content: "",
        toolCalls: [
          { id: "c1", type: "function", function: { name: "query_records", arguments: JSON.stringify({ kind: "temperature" }) } },
          { id: "c2", type: "function", function: { name: "get_growth_overview", arguments: "{}" } },
          { id: "c3", type: "function", function: { name: "get_health_schedule", arguments: "{}" } },
        ],
      };
    }
    return {
      content: "[r1]\n今天 09:00 测过耳温 38.2℃，最近体重 7.2 kg。",
      toolCalls: [],
    };
  };

  const askRes = await handleBotChat(
    { babyId: "b1", text: "今天体温和最近体重、疫苗情况怎么样？", now: NOW },
    { botStore, loadData: store.botData, pushRecords, chat: fakeChat },
  );
  assert.match(capturedSystem, /配方奶品牌为启赋/);
  assert.match(askRes.assistantMessage.content, /38.2/);
  assert.equal(askRes.assistantMessage.cards[0]?.entryId, "e-temp-1");

  let editStep = 0;
  const editChat = async (): Promise<ChatReply> => {
    editStep++;
    if (editStep === 1) {
      return {
        content: "",
        toolCalls: [{ id: "q1", type: "function", function: { name: "query_records", arguments: JSON.stringify({ kind: "feeding" }) } }],
      };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: "u1",
          type: "function",
          function: {
            name: "update_care_record",
            arguments: JSON.stringify({ ref: "r1", fields: { amountMl: 110 } }),
          },
        },
      ],
    };
  };
  const editRes = await handleBotChat(
    { babyId: "b1", text: "把今天喂奶量改成 110", now: NOW },
    { botStore, loadData: store.botData, pushRecords, chat: editChat },
  );
  assert.equal(editRes.assistantMessage.action?.status, "pending");
  assert.equal(editRes.assistantMessage.action?.actionKind, "update");
  assert.equal(store.botData().entries.find((e) => e.id === "e-feed-1")?.care?.amountMl, 90);

  const confirmedEdit = confirmBotAction(editRes.assistantMessage.action!.id, {
    botStore,
    loadData: store.botData,
    pushRecords,
    now: NOW,
  });
  assert.equal(confirmedEdit.ok, true);
  assert.equal(store.botData().entries.find((e) => e.id === "e-feed-1")?.care?.amountMl, 110);

  undoBotAction(editRes.assistantMessage.action!.id, { botStore, loadData: store.botData, pushRecords, now: NOW });
  assert.equal(store.botData().entries.find((e) => e.id === "e-feed-1")?.care?.amountMl, 90);

  let delStep = 0;
  const delChat = async (): Promise<ChatReply> => {
    delStep++;
    if (delStep === 1) {
      return {
        content: "",
        toolCalls: [{ id: "q2", type: "function", function: { name: "query_records", arguments: JSON.stringify({ kind: "feeding" }) } }],
      };
    }
    return {
      content: "",
      toolCalls: [{ id: "d1", type: "function", function: { name: "delete_care_record", arguments: JSON.stringify({ ref: "r1" }) } }],
    };
  };
  const delRes = await handleBotChat(
    { babyId: "b1", text: "删掉上午那顿奶", now: NOW },
    { botStore, loadData: store.botData, pushRecords, chat: delChat },
  );
  assert.equal(delRes.assistantMessage.action?.status, "pending");
  assert.equal(delRes.assistantMessage.action?.actionKind, "delete");

  confirmBotAction(delRes.assistantMessage.action!.id, { botStore, loadData: store.botData, pushRecords, now: NOW });
  assert.equal(store.botData().entries.some((e) => e.id === "e-feed-1"), false);

  const undoDel = undoBotAction(delRes.assistantMessage.action!.id, { botStore, loadData: store.botData, pushRecords, now: NOW });
  assert.equal(undoDel.ok, true);
  assert.equal(store.botData().entries.some((e) => e.care?.amountMl === 90), true);

  const cancelRes = cancelBotAction(delRes.assistantMessage.action!.id, botStore);
  assert.equal(cancelRes.ok, false);
  store.close();
});

test("模型可凭完整或前缀记忆 ID 删除记忆，且不存在的 babyId 不串用其他宝宝资料", async () => {
  const { store, botStore, pushRecords } = setup();
  const mem = botStore.insertMemory({
    scope: "baby",
    babyId: "b1",
    category: "preference",
    content: "旧的奶粉品牌",
  });

  let promptWithMemory = "";
  let step = 0;
  const deleteMemChat = async (messages: ChatMessage[]): Promise<ChatReply> => {
    promptWithMemory = messages[0]!.content;
    step++;
    if (step === 1) {
      return {
        content: "",
        toolCalls: [
          {
            id: "dm1",
            type: "function",
            function: { name: "delete_memory", arguments: JSON.stringify({ id: mem.id.slice(0, 8) }) },
          },
        ],
      };
    }
    return { content: "已经删掉这条旧记忆。", toolCalls: [] };
  };

  await handleBotChat(
    { babyId: "b1", text: "忘掉旧的奶粉品牌", now: NOW },
    { botStore, loadData: store.botData, pushRecords, chat: deleteMemChat },
  );
  assert.ok(promptWithMemory.includes(mem.id));
  assert.equal(botStore.listMemories("b1").length, 0);

  let unknownBabyPrompt = "";
  await handleBotChat(
    { babyId: "unknown-baby", text: "今天怎么样", now: NOW },
    {
      botStore,
      loadData: store.botData,
      pushRecords,
      chat: async (messages) => {
        unknownBabyPrompt = messages[0]!.content;
        return { content: "记录里还看不出来。", toolCalls: [] };
      },
    },
  );
  assert.doesNotMatch(unknownBabyPrompt, /小满/);

  botStore.reset();
  assert.equal(botStore.listMessages("b1").length, 0);
  assert.equal(botStore.listMemories().length, 0);
  store.close();
});
