import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandler, openStore } from "../server/sync.ts";
import type { BotChatResponse, BotMessage, BotRule, BotTurnResult } from "../server/bot/types.ts";

const KEY = "k".repeat(40);
const MCP_TOKEN = "m".repeat(40);

test("Bot 写入只认有效宝宝，单宝宝旧调用可用，多宝宝确认不串档", async (context) => {
  const server = await startServer();
  context.after(server.close);
  const post = (path: string, body: object) => fetch(server.base + path, {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const chat = (body: object) => post("/sync/bot/chat", { text: "刚刚喂奶九十毫升", ...body });
  assert.equal((await chat({ babyId: "gone" })).status, 404);
  assert.equal((await chat({ babyId: 12 })).status, 400);
  assert.equal((await chat({})).status, 200);
  const profiles = ["b1", "b2"].map(id => ({ id, name: id, birthDate: "" }));
  const setProfiles = (ids: typeof profiles) => post("/sync/push", { deviceId: "phone", singletons: { profiles: ids } });
  await setProfiles(profiles);
  assert.equal((await chat({})).status, 400);
  const pending = await (await chat({ babyId: "b1", text: "刚测体温37.2度" })).json() as BotTurnResult;
  const path = `/sync/bot/actions/${pending.assistantMessage.action!.id}/confirm`;
  assert.equal((await post(path, { babyId: "b2" })).status, 409);
  assert.equal((await post(path, {})).status, 400);
  await setProfiles(profiles.slice(1));
  assert.equal((await post(path, { babyId: "b1" })).status, 409);
  const data = await (await post("/sync/pull", { deviceId: "other" })).json() as { records: {payload: {babyId: string}}[] };
  assert.deepEqual(data.records.map(record => record.payload.babyId), ["b1"]);
});

test("HTTP 补录按子项校验时间，非法日期、额外字段和空值不能确认", async (context) => {
  const server = await startServer();
  context.after(server.close);
  const post = (path: string, body: object) => fetch(server.base + path, {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ babyId: "b1", ...body }),
  });
  const turn = await (await post("/sync/bot/chat", { text: "昨晚喂奶九十毫升" })).json() as BotTurnResult;
  const action = turn.assistantMessage.action!;
  const path = `/sync/bot/actions/${action.id}/confirm`;
  const stamp = "2026-01-03T12:15";
  for (const times of [{}, [], { bad: stamp }, { [action.targetId]: "2026-02-30T11:00" }, { [action.targetId]: "2999-01-01T12:00" }]) {
    assert.equal((await post(path, { times })).status, 400);
  }
  const confirmed = await post(path, { times: { [action.targetId]: stamp } });
  assert.equal(confirmed.status, 200);
  const data = await (await post("/sync/pull", { deviceId: "other" })).json() as { records: {payload: {capturedAt: string}}[] };
  assert.deepEqual(data.records.map(record => record.payload.capturedAt), [stamp]);
});

async function startServer(dbPath = ":memory:") {
  const store = openStore(dbPath);
  store.push({
    deviceId: "app-1",
    records: [],
    singletons: {
      profiles: [{ id: "b1", name: "小满", birthDate: "2026-07-13" }],
    },
  });
  const server = createServer(
    createHandler({
      store,
      key: KEY,
      mcpToken: MCP_TOKEN,
      allowHttp: true,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}

test("Bot HTTP 端点鉴权隔离：MCP 令牌进不去 /sync/bot/*，家庭密钥完成记账与同步闭环", async () => {
  const { base, close } = await startServer();
  try {
    const denied = await fetch(`${base}/sync/bot/status`, {
      headers: { authorization: `Bearer ${MCP_TOKEN}` },
    });
    assert.equal(denied.status, 401);

    const status = await fetch(`${base}/sync/bot/status`, {
      headers: { authorization: `Bearer ${KEY}` },
    });
    assert.equal(status.status, 200);
    assert.equal(((await status.json()) as { ok: boolean }).ok, true);

    const chatRes = await fetch(`${base}/sync/bot/chat`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ babyId: "b1", text: "刚喝了100奶粉" }),
    });
    assert.equal(chatRes.status, 200);
    const chatBody = (await chatRes.json()) as {
      assistantMessage: { action?: { id: string; status: string } };
      syncNow: number | null;
    };
    assert.equal(chatBody.assistantMessage.action?.status, "applied");
    assert.ok(chatBody.syncNow);

    const pullRes = await fetch(`${base}/sync/pull`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "phone-1" }),
    });
    const pullBody = (await pullRes.json()) as {
      records: Array<{ kind: string; payload: { care?: { amountMl?: number } } }>;
    };
    assert.equal(pullBody.records.length, 1);
    assert.equal(pullBody.records[0]!.payload.care?.amountMl, 100);

    const undoRes = await fetch(`${base}/sync/bot/actions/${chatBody.assistantMessage.action!.id}/undo`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(undoRes.status, 200);

    const memRes = await fetch(`${base}/sync/bot/memories`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ babyId: "b1", category: "preference", scope: "baby", content: "喜欢温奶" }),
    });
    assert.equal(memRes.status, 200);
    const memBody = (await memRes.json()) as { memory: { id: string } };

    const patchMem = await fetch(`${base}/sync/bot/memories/${memBody.memory.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ content: "喜欢40度温奶" }),
    });
    assert.equal(patchMem.status, 200);

    const listMem = await fetch(`${base}/sync/bot/memories?babyId=b1`, {
      headers: { authorization: `Bearer ${KEY}` },
    });
    const listBody = (await listMem.json()) as { memories: Array<{ content: string }> };
    assert.equal(listBody.memories[0]!.content, "喜欢40度温奶");

    const rulesRes = await fetch(`${base}/sync/bot/rules?babyId=b1`, {
      headers: { authorization: `Bearer ${KEY}` },
    });
    assert.equal(rulesRes.status, 200);
  } finally {
    await close();
  }
});

test("HTTP 同一请求并发或重启后重试只记一次，新请求允许再次记录同内容", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "babytime-bot-retry-"));
  const dbPath = join(directory, "sync.db");
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  t.after(async () => {
    await server?.close();
    rmSync(directory, { recursive: true });
  });
  server = await startServer(dbPath);
  const post = (path: string, body: object) => fetch(server!.base + path, {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const original = { babyId: "b1", text: "刚喝了100奶粉", requestId: "same-turn" };
  const submit = (body = original) => post("/sync/bot/chat", body);
  const [first, second] = await Promise.all([submit(), submit()]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const firstTurn = await first.json() as BotTurnResult;
  assert.deepEqual(await second.json(), firstTurn);
  await server.close();
  server = undefined;
  server = await startServer(dbPath);
  assert.deepEqual(await (await submit()).json(), firstTurn);
  assert.equal((await submit({ ...original, text: "刚喝了120奶粉" })).status, 409);

  const newTurn = await (await submit({ ...original, requestId: "new-turn" })).json() as BotTurnResult;
  assert.notEqual(newTurn.assistantMessage.action?.id, firstTurn.assistantMessage.action?.id);
  const pull = await (await post("/sync/pull", { deviceId: "phone-1" })).json() as { records: unknown[] };
  assert.equal(pull.records.length, 2);
});

test("报告 HTTP 无需模型往返，快照经消息流与服务重启保留，周期提醒可配置", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "babytime-bot-report-"));
  const dbPath = join(directory, "sync.db");
  let active: Awaited<ReturnType<typeof startServer>> | undefined;
  t.after(async () => {
    await active?.close();
    rmSync(directory, { recursive: true });
  });
  active = await startServer(dbPath);
  const headers = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
  const reportRequest = { babyId: "b1", text: "本月月报", requestId: "monthly-report", useClientModel: true };
  const sendReport = () => fetch(active!.base + "/sync/bot/chat", { method: "POST", headers, body: JSON.stringify(reportRequest) });
  const response = await sendReport();
  assert.equal(response.status, 200);
  const turn = await response.json() as BotTurnResult;
  assert.ok(turn.assistantMessage.meta.report);
  assert.equal(turn.assistantMessage.meta.report.period, "month");
  assert.equal(turn.assistantMessage.meta.usedAi, false);
  const feed = await (await fetch(active.base + "/sync/bot/feed?babyId=b1", { headers })).json() as { messages: BotMessage[] };
  assert.deepEqual(feed.messages.find((message) => message.id === turn.assistantMessage.id)?.meta.report, turn.assistantMessage.meta.report);
  const definitions = await (await fetch(active.base + "/sync/bot/rules?babyId=b1", { headers })).json() as { rules: BotRule[] };
  assert.equal(definitions.rules.find((rule) => rule.ruleKind === "weekly_digest")?.enabled, true);
  assert.equal(definitions.rules.find((rule) => rule.ruleKind === "monthly_digest")?.enabled, true);
  const update = await fetch(active.base + "/sync/bot/rules", {
    method: "PUT", headers,
    body: JSON.stringify({ babyId: "b1", rules: [{ ruleKind: "weekly_digest", enabled: false, config: { hour: 10 } }] }),
  });
  assert.equal(update.status, 200);
  const updated = await update.json() as { rules: BotRule[] };
  assert.equal(updated.rules.find((rule) => rule.ruleKind === "weekly_digest")?.enabled, false);
  assert.equal(updated.rules.find((rule) => rule.ruleKind === "weekly_digest")?.config.hour, 10);
  await active.close();
  active = undefined;
  active = await startServer(dbPath);
  assert.deepEqual(await (await sendReport()).json(), turn);
  const savedFeed = await (await fetch(active.base + "/sync/bot/feed?babyId=b1", { headers })).json() as { messages: BotMessage[] };
  assert.deepEqual(savedFeed.messages.find((message) => message.id === turn.assistantMessage.id)?.meta.report, turn.assistantMessage.meta.report);
});

test("Bot 把长问题完整交给模型，普通问答可直接返回，超过上限时拒收", async (t) => {
  const { base, close } = await startServer();
  t.after(close);
  const post = (body: object) => fetch(`${base}/sync/bot/chat`, {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const ending = "\n请根据这些背景编一个有 3 只小兔子的睡前故事。";
  const text = "背景".repeat(1_000).slice(0, 2_000 - ending.length) + ending;
  const request = { babyId: "b1", text, requestId: "open-question", useClientModel: true };

  const first = await post(request);
  assert.equal(first.status, 200);
  const step = await first.json() as BotChatResponse;
  assert.ok("modelRequest" in step);
  assert.deepEqual(step.modelRequest.messages.at(-1), { role: "user", content: text });
  assert.match(step.modelRequest.messages[0]!.content, /通用问题[^。]*直接回答/);

  const content = "3 只小兔子约好轮流讲故事。";
  const completed = await post({ ...request, modelResponse: { id: step.modelRequest.id, reply: { content, toolCalls: [] } } });
  assert.equal(completed.status, 200);
  const turn = await completed.json() as BotTurnResult;
  assert.equal(turn.userMessage.content, text);
  assert.equal(turn.assistantMessage.content, content);
  assert.equal(turn.assistantMessage.action, undefined);
  assert.equal(turn.syncNow, null);

  const oversized = await post({ text: text + "哈", requestId: "oversized" });
  assert.equal(oversized.status, 400);
  assert.match((await oversized.json() as { error: string }).error, /2000/);
});

test("浏览器模型多轮记账在结束后只提交一次，中途取消不留记录或对话", async (t) => {
  const { base, close } = await startServer();
  t.after(close);
  const post = (path: string, body: object) => fetch(base + path, {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const original = { babyId: "b1", text: "刚喝了80毫升奶", requestId: "client-model-turn", useClientModel: true };
  const submit = (continuation: object = {}) => post("/sync/bot/chat", { ...original, ...continuation });
  const getPrompt = async (response: Response) => {
    assert.equal(response.status, 200);
    const step = await response.json() as BotChatResponse;
    assert.ok("modelRequest" in step);
    return step.modelRequest;
  };
  const getRecords = async () => {
    const response = await post("/sync/pull", { deviceId: "phone-1" });
    return (await response.json() as { records: unknown[] }).records;
  };
  const toolReply = {
    content: "",
    toolCalls: [{
      id: "tool-a",
      type: "function",
      function: {
        name: "create_care_record",
        arguments: JSON.stringify({ kind: "feeding", fields: { amountMl: 80, feedingMethod: "bottle-formula" } }),
      },
    }],
  };

  const first = await getPrompt(await submit());
  assert.ok(first.tools.some((tool) => tool.function.name === "create_care_record"));
  assert.equal((await getPrompt(await submit())).id, first.id);
  const second = await getPrompt(await submit({ modelResponse: { id: first.id, reply: toolReply } }));
  assert.equal(second.messages.at(-1)?.role, "tool");
  assert.equal((await getRecords()).length, 0);
  assert.deepEqual(await (await submit({ modelResponse: { id: second.id, reply: null } })).json(), { ok: true });
  const feed = await fetch(`${base}/sync/bot/feed?babyId=b1`, { headers: { authorization: `Bearer ${KEY}` } });
  assert.deepEqual((await feed.json() as { messages: unknown[] }).messages, []);
  assert.equal((await getRecords()).length, 0);

  const retry = await getPrompt(await submit());
  assert.notEqual(retry.id, first.id);
  assert.equal((await submit({ modelResponse: { id: first.id, reply: toolReply } })).status, 409);
  const finish = await getPrompt(await submit({ modelResponse: { id: retry.id, reply: toolReply } }));
  const lastStep = { modelResponse: { id: finish.id, reply: { content: "已记下这次喝奶。", toolCalls: [] } } };
  const [left, right] = await Promise.all([submit(lastStep), submit(lastStep)]);
  assert.equal(left.status, 200);
  assert.equal(right.status, 200);
  const committed = await left.json() as BotTurnResult;
  assert.equal(committed.assistantMessage.action?.status, "applied");
  assert.equal(committed.assistantMessage.meta.usedAi, true);
  assert.deepEqual(await right.json(), committed);
  assert.deepEqual(await (await submit()).json(), committed);
  assert.equal((await getRecords()).length, 1);
});
