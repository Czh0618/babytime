import assert from "node:assert/strict";
import { test } from "node:test";
import * as bot from "../src/lib/bot-service.ts";
import { openStore } from "../server/sync.ts";
import { openBotStore } from "../server/bot/store.ts";
import { handleBotChat } from "../server/bot/runtime.ts";
import { runSync } from "../src/domain/sync.ts";
import { aggregateByDay } from "../src/domain/stats.ts";
import { emptyWorkspace } from "../src/domain/seed.ts";

test("丢失已提交响应、重开离线、重试及同文新操作不会双写", async (t) => {
  const data = new Map<string, string>([["babytime.sync", JSON.stringify({ key: "test", enabled: true })]]);
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
  for (const [name, value] of Object.entries({ window: { isSecureContext: true, sessionStorage: storage }, localStorage: storage })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : Reflect.deleteProperty(globalThis, name));
  }
  const store = openStore();
  t.after(() => store.close());
  store.push({ deviceId: "setup", records: [], singletons: { profiles: [{ id: "b1", name: "宝宝", birthDate: "2026-01-01" }] } });
  const botStore = openBotStore(store.db);
  const ids: string[] = [];
  let loseResponse = true;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body));
    ids.push(input.requestId);
    const result = await handleBotChat(input, {
      botStore, loadData: store.botData,
      pushRecords: (records) => store.push({ deviceId: "bot", records }),
    });
    if (loseResponse) { loseResponse = false; throw new TypeError("丢失响应"); }
    return Response.json(result);
  });
  const text = "刚喝了90毫升奶";
  await assert.rejects(bot.sendBotChat("b1", text));
  const reloaded: typeof bot = await import(new URL("../src/lib/bot-service.ts?recovery-reopen", import.meta.url).href);
  assert.ok(await reloaded.getBotChatRecovery("b1", text));
  data.set("babytime.sync", JSON.stringify({ key: "test", enabled: false }));
  await assert.rejects(reloaded.sendBotChat("b1", text), (error) => reloaded.classifyBotChatError(error) === "unknown");
  assert.equal(ids.length, 1);
  data.set("babytime.sync", JSON.stringify({ key: "test", enabled: true }));
  await reloaded.sendBotChat("b1", text);
  let ws = emptyWorkspace();
  const sync = async () => runSync({
    since: null, deviceId: "phone", read: () => ws,
    merge: async (change) => { const next = structuredClone(ws); change(next); ws = next; },
    transport: async (path, body) => path === "/sync/pull"
      ? store.pull((body as { since?: number }).since, "phone")
      : store.push(body as never),
  });
  await sync();
  const day = ws.entries[0]!.capturedAt.slice(0, 10);
  assert.deepEqual([aggregateByDay(ws.entries, 1, day)[0]!.feedingCount, aggregateByDay(ws.entries, 1, day)[0]!.intakeMl], [1, 90]);
  await reloaded.sendBotChat("b1", text, { newOperation: true });
  await sync();
  assert.deepEqual([aggregateByDay(ws.entries, 1, day)[0]!.feedingCount, aggregateByDay(ws.entries, 1, day)[0]!.intakeMl], [2, 180]);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
  loseResponse = true;
  const mixed = "刚喝了90毫升奶，换了尿布";
  await assert.rejects(reloaded.sendBotChat("b1", mixed));
  await reloaded.sendBotChat("b1", mixed);
  await sync();
  const totals = aggregateByDay(ws.entries, 1, day)[0]!;
  assert.deepEqual([totals.feedingCount, totals.intakeMl, totals.diaperCount], [3, 270, 1]);
  assert.doesNotMatch(JSON.stringify([...data]), /刚喝了90毫升奶/);
});
