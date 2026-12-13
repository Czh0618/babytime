import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../server/sync.ts";
import { openBotStore } from "../server/bot/store.ts";
import { handleBotChat, isMedicalAdviceQuestion } from "../server/bot/runtime.ts";
import { cancelBotAction, confirmBotAction, undoBotAction, type BotPushFn } from "../server/bot/actions.ts";
import type { BotChatFn } from "../server/bot/types.ts";
import type { ChatMessage, ChatReply, ChatTool } from "../src/domain/agent.ts";

const NOW = new Date(2026, 10, 29, 14, 30);

test("模糊时间逐项核对，刷新后时间提示保留，跨日补录整批生效", async (context) => {
  const { store, botStore, pushRecords } = setup();
  context.after(() => store.close());
  const now = new Date("2026-12-12T16:30");
  const deps = { botStore, loadData: store.botData, pushRecords, now };
  const turn = await handleBotChat({ babyId: "b1", text: "昨晚喂奶90毫升，昨天换了尿布", now }, deps);
  const action = turn.assistantMessage.action!;
  assert.equal(action.status, "pending");
  assert.doesNotMatch(action.summary, /12-12 16:30/);
  const fields = openBotStore(store.db).getAction(action.id)!.timePrompts!;
  assert.equal(fields.length, 2);
  assert.match(fields[0]!.hint, /昨晚/);
  const times = { [fields[0]!.id]: "2026-12-11T22:15" };
  assert.equal(confirmBotAction(action.id, { ...deps, times }).ok, false);
  assert.equal(store.botData().entries.length, 3);
  times[fields[1]!.id] = "2026-12-11T23:05";
  const result = confirmBotAction(action.id, { ...deps, times });
  assert.ok(result.ok);
  assert.equal(result.action.timePrompts, undefined);
  assert.match(result.action.summary, /12-11 22:15/);
  assert.deepEqual(store.botData().entries.filter(item => item.capturedAt.startsWith("2026-12-11"))
    .map(item => item.capturedAt).sort(), ["2026-12-11T22:15", "2026-12-11T23:05"]);
});

test("模型误把普通问题变为记账调用时不入账，测量与日常混合时整批待核对", async (context) => {
  const { store, botStore, pushRecords } = setup();
  context.after(() => store.close());
  const deps = { botStore, loadData: store.botData, pushRecords };
  const chat: BotChatFn = async messages => messages.at(-1)?.role === "tool"
    ? { content: "完成", toolCalls: [] }
    : { content: "", toolCalls: [toolCall("create_care_record", { kind: "feeding", fields: { amountMl: 90 } })] };
  const turn = await handleBotChat({ babyId: "b1", text: "宝宝一顿喝90毫升算多吗？", now: NOW }, { ...deps, chat });
  assert.equal(turn.syncNow, null);
  assert.equal(store.botData().entries.length, 3);
  const batch = await handleBotChat({ babyId: "b1", text: "喂奶90毫升，头围40厘米", now: NOW }, deps);
  assert.equal(batch.assistantMessage.action?.status, "pending");
  assert.equal(store.botData().entries.length, 3);
});

test("剩余奶量不能按冲调量计入摄入，缺少原文依据的备注不能混入直存", async (context) => {
  const { store, botStore, pushRecords } = setup();
  context.after(() => store.close());
  for (const text of ["宝宝不喝奶90毫升", "宝宝拒绝喝奶", "刚喂了120毫升奶还剩30毫升", "刚喝了90毫升奶，可能有点困", "刚喝了90毫升奶，天气晴朗"]) {
    const turn = await handleBotChat({ babyId: "b1", text, now: NOW }, { botStore, loadData: store.botData, pushRecords });
    assert.equal(turn.syncNow, null, text);
  }
  assert.equal(store.botData().entries.length, 3);
});

test("模型执行期间原宝宝被删除，不写入旧档案或留下对话", async (context) => {
  const { store, botStore, pushRecords } = setup();
  context.after(() => store.close());
  await assert.rejects(handleBotChat({ babyId: "b1", text: "刚喝了90毫升奶", now: NOW }, {
    botStore, loadData: store.botData, pushRecords,
    chat: async messages => {
      store.push({ deviceId: "phone", singletons: { profiles: [{ id: "b2", name: "二宝", birthDate: "" }] } });
      return messages.at(-1)?.role === "tool" ? { content: "好了", toolCalls: [] } :
        { content: "", toolCalls: [toolCall("create_care_record", { kind: "feeding", fields: { amountMl: 90 } })] };
    },
  }), /宝宝档案/);
  assert.equal(store.botData().entries.length, 3);
  assert.equal(botStore.listMessages("b1").length, 0);
});

test("明确请求日报周报月报直接生成快照，启用模型时也不调用模型或写照护记录", async (t) => {
  const { store, botStore, pushRecords } = setup();
  t.after(() => store.close());
  for (const [text, period, from, to] of [
    ["今日日报", "day", "2026-11-29", "2026-11-29"],
    ["昨天日报", "day", "2026-11-28", "2026-11-28"],
    ["本周周报", "week", "2026-11-23", "2026-11-29"],
    ["生成上周周报", "week", "2026-11-16", "2026-11-22"],
    ["本月月报", "month", "2026-11-01", "2026-11-29"],
    ["请给我上月月报", "month", "2026-10-01", "2026-10-31"],
  ] as const) {
    const response = await handleBotChat({ babyId: "b1", text, now: NOW }, {
      botStore, loadData: store.botData, pushRecords,
      chat: async () => { throw new Error("报告不应调用模型"); },
    });
    const { report } = response.assistantMessage.meta;
    assert.ok(report);
    assert.deepEqual([report.period, report.from, report.to], [period, from, to]);
    assert.equal(report.babyName, "小满");
    assert.equal(response.assistantMessage.meta.local, true);
    assert.equal(response.assistantMessage.meta.usedAi, false);
    if (text === "今日日报") assert.ok(report.highlights.includes("最高体温 38.2℃"));
    assert.equal(response.assistantMessage.action, undefined);
    assert.equal(response.syncNow, null);
  }
  assert.equal(store.botData().entries.length, 3);
});

test("报告只汇总当前宝宝，旧无归属记录仅属于默认宝宝，已生成快照不会随记录修改而变化", async (t) => {
  const { store, botStore, pushRecords } = setup();
  t.after(() => store.close());
  const base = store.botData().entries[0]!;
  store.push({
    deviceId: "app-1",
    records: [
      { kind: "entry", id: "legacy", payload: { ...base, id: "legacy", babyId: undefined, care: { ...base.care!, amountMl: 30 } } },
      { kind: "entry", id: "b2-feed", payload: { ...base, id: "b2-feed", babyId: "b2", care: { ...base.care!, amountMl: 50 } } },
    ],
    singletons: { profiles: [...store.botData().profiles.map((profile) => ({ ...profile })), { id: "b2", name: "二宝", birthDate: "2026-10-01" }] },
  });
  const response = await handleBotChat({ babyId: "b1", text: "本周周报", now: NOW }, { botStore, loadData: store.botData, pushRecords });
  const b2 = await handleBotChat({ babyId: "b2", text: "本周周报", now: NOW }, { botStore, loadData: store.botData, pushRecords });
  assert.equal(response.assistantMessage.meta.report!.metrics[1]!.value, "120 ml");
  assert.equal(b2.assistantMessage.meta.report!.metrics[1]!.value, "50 ml");
  const snapshot = structuredClone(response.assistantMessage.meta.report);
  store.push({ deviceId: "app-1", records: [{ kind: "entry", id: base.id, payload: { ...base, care: { ...base.care!, amountMl: 200 } } }] });
  const reopenedBot = openBotStore(store.db);
  assert.deepEqual(reopenedBot.getMessage(response.assistantMessage.id)?.meta.report, snapshot);
});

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
  assert.equal(isMedicalAdviceQuestion("布洛芬应该用几毫升？"), true);
  assert.equal(isMedicalAdviceQuestion("宝宝要不要打疫苗？"), true);
  assert.equal(isMedicalAdviceQuestion("体温偏高吗？"), true);

  assert.equal(isMedicalAdviceQuestion("发烧38度5喂了美林2.5ml"), false);
  assert.equal(isMedicalAdviceQuestion("今天体温最高多少度"), false);
  assert.equal(isMedicalAdviceQuestion("上次喂奶几点"), false);
  assert.equal(isMedicalAdviceQuestion("上次美林用了几毫升？"), false);
  assert.equal(isMedicalAdviceQuestion("换尿布时宝宝总翻身怎么办？"), false);
  assert.equal(isMedicalAdviceQuestion("奶瓶清洗完有水珠正常吗？"), false);
  assert.equal(isMedicalAdviceQuestion("上次喂了几毫升？"), false);
  assert.equal(isMedicalAdviceQuestion("找不到疫苗记录怎么办？"), false);
  assert.equal(isMedicalAdviceQuestion("宝宝今天打疫苗吗？"), false);
  assert.equal(isMedicalAdviceQuestion("药箱用多少升比较合适？"), false);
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
  await assert.rejects(handleBotChat(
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
  ), /宝宝档案/);
  assert.equal(unknownBabyPrompt, "");
  assert.equal(botStore.listMessages("unknown-baby").length, 0);

  botStore.reset();
  assert.equal(botStore.listMessages("b1").length, 0);
  assert.equal(botStore.listMemories().length, 0);
  store.close();
});
