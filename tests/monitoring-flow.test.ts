import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createServer } from "node:http";
import { createECDH } from "node:crypto";
import { createHandler, openStore } from "../server/sync.ts";
import { openBotStore } from "../server/bot/store.ts";
import { aggregateByDay } from "../src/domain/stats.ts";
import { emptyWorkspace } from "../src/domain/seed.ts";
import { createBackup, decodeBackup } from "../src/lib/backup.ts";
import type { BotMessage } from "../server/bot/types.ts";
import type { ObservationCandidate } from "../src/domain/observations.ts";

async function app(context: TestContext) {
  const clock = () => new Date("2026-12-13T09:00").getTime();
  const store = openStore(":memory:", clock);
  const key = "test".repeat(10);
  const botStore = openBotStore(store.db, clock);
  const server = createServer(createHandler({ store, botStore, clock, key, allowHttp: true, pushPublicKey: "test-public-key" }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  context.after(() => {
    server.close();
    store.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/sync/`;
  const call = (path: string, body?: object, token = key) => fetch(base + path, {
    method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}` },
    body: body && JSON.stringify(body),
  });
  store.push({ deviceId: "family", singletons: { profiles: [{ id: "a", name: "宝宝", birthDate: "" }] } });
  return { store, botStore, call };
}

test("家庭提醒入队、已读、两人并发处理和取消投递是独立状态", async context => {
  const { store, call } = await app(context);
  const clientKey = createECDH("prime256v1");
  clientKey.generateKeys();
  const subscription = { endpoint: "https://web.push.apple.com/test", keys: {
    p256dh: clientKey.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 3).toString("base64url"),
  } };
  assert.equal((await call("bot/push/subscribe", subscription)).status, 200);
  store.push({ deviceId: "phone", records: [{ id: "milk", kind: "entry", payload: {
    id: "milk", babyId: "a", capturedAt: "2026-12-13T08:30", care: { kind: "feeding", amountMl: 90 },
  } }] });
  const run = await call("bot/proactive/run", { babyId: "a", force: true });
  const messages = (await run.json() as {created: BotMessage[]}).created;
  const message = messages.find(item => item.meta.ruleKind === "daily_digest")!;
  assert.ok(message);
  const status = () => store.db.prepare("select status from bot_deliveries where message_id=?").get(message.id)?.status;
  assert.equal(status(), "pending");
  const pending = async () => (await (await call("bot/reminders/pending")).json() as { messages: BotMessage[] }).messages;
  await call("bot/feed/read", { babyId: "a", ids: [message.id] });
  assert.ok((await pending()).some(item => item.id === message.id));
  const feed = async () => (await (await call("bot/feed?babyId=a")).json() as {messages: BotMessage[]}).messages;
  assert.equal((await feed()).find(item => item.id === message.id)?.processedMs, undefined);
  const process = (babyId: string) => call("bot/reminders/resolve", { babyId, messageId: message.id });
  assert.equal((await process("b")).status, 404);
  const results = await Promise.all([process("a"), process("a")]);
  const changed = await Promise.all(results.map(async result => (await result.json() as {changed: boolean}).changed));
  assert.deepEqual(changed.sort(), [false, true]);
  assert.equal(status(), "cancelled");
  assert.ok(!(await pending()).some(item => item.id === message.id));
  assert.ok((await feed()).find(item => item.id === message.id)?.processedMs);
  await call("bot/push/unsubscribe", { endpoint: subscription.endpoint });
  assert.equal(store.db.prepare("select count(*) as count from bot_push_subscriptions where active=1").get()?.count, 0);
});

test("补录后能在原报告生成新版，原有分享快照保留", async context => {
  const { call, botStore } = await app(context);
  const chat = (text: string) => call("bot/chat", { babyId: "a", text });
  await chat("刚刚喂奶90毫升");
  const original = (await (await chat("今日日报")).json() as {assistantMessage: BotMessage}).assistantMessage;
  await chat("刚刚喂奶80毫升");
  const feed = await (await call("bot/feed?babyId=a")).json() as {messages: BotMessage[]};
  assert.equal(feed.messages.find(item => item.id === original.id)?.reportChanged, true);
  const result = await call("bot/reports/refresh", { babyId: "a", messageId: original.id });
  assert.equal(result.status, 200);
  assert.equal((await result.json() as {message: BotMessage}).message.meta.report?.metrics[1]?.value, "170 ml");
  assert.equal(botStore.getMessage(original.id)?.meta.report?.metrics[1]?.value, "90 ml");
});

test("真实同步入口隔离设备凭证，夜间回放合并声音，确认一次，保留家人喂奶", async context => {
  const { store, call } = await app(context);
  const device = await call("observations/devices", { babyId: "a", name: "卧室", heartbeatIntervalMs: 60000 });
  assert.equal(device.status, 201);
  const { token } = await device.json() as {token: string};
  assert.equal((await call("pull", {}, token)).status, 401);
  assert.equal((await call("bot/status", undefined, token)).status, 401);
  const start = { id: "sleep", babyId: "a", capturedAt: "2026-12-12T22:10", title: "睡着了", tag: "睡眠", note: "",
    milestone: false, favorite: false, care: { kind: "sleep", sleepState: "asleep", sourceText: "睡着了" } };
  const milk = { ...start, id: "milk", title: "喂奶", tag: "喂奶", capturedAt: "2026-12-13T02:16", care: { kind: "feeding", amountMl: 90, sourceText: "家人记录" } };
  store.push({ deviceId: "family", records: [start, milk].map(payload => ({ kind: "entry", id: payload.id, payload })) });
  const send = (eventId: string, time: string, kind = "sound") => call("observations", {
    eventId, bindingVersion: 1, kind, occurredAt: `2026-12-13T${time}+08:00`, timeZone: "Asia/Shanghai",
    ...(kind === "sound" ? { data: { sound: "cry" } } : {}),
  }, token);
  assert.equal((await send("first", "02:13:00")).status, 201);
  assert.equal((await send("first", "02:13:00")).status, 200);
  await send("second", "02:13:20");
  await send("last", "02:18:00", "heartbeat");
  const { candidates } = await (await call("observations/candidates?babyId=a")).json() as { candidates: ObservationCandidate[] };
  assert.equal(candidates.length, 1);
  const item = candidates[0]!;
  assert.equal(item.evidence.length, 2);
  const days = () => aggregateByDay(store.botData().entries, 2, "2026-12-13");
  assert.deepEqual(days().map(day => day.sleepMinutes), [0, 0]);
  const path = `observations/candidates/${item.id}/resolve`;
  const body = { operationId: "wake", version: item.version, babyId: "a", decision: "accept", care: {
    kind: "sleep", sleepState: "awake", sourceText: "已确认醒来",
  } };
  assert.equal((await call(path, body)).status, 200);
  assert.equal((await call(path, body)).status, 200);
  assert.equal((await call(path, { ...body, operationId: "stale" })).status, 409);
  assert.deepEqual(days().map(day => [day.sleepMinutes, day.intakeMl]), [[110, 0], [133, 90]]);
  const workspace = emptyWorkspace(() => "a");
  workspace.entries = store.botData().entries;
  const backup = JSON.stringify(await createBackup(workspace));
  assert.ok(!backup.includes(token) && !backup.includes(item.id));
  const restored = decodeBackup(backup).workspace;
  assert.deepEqual(aggregateByDay(restored.entries, 2, "2026-12-13").map(day => [day.sleepMinutes, day.intakeMl]), [[110, 0], [133, 90]]);
  assert.equal((await send("first", "02:13:00")).status, 200);
  assert.equal(store.botData().entries.length, 2);
  await call("reset", { confirm: "清空同步数据" });
  assert.equal((await send("old", "02:14:00")).status, 401);
});
