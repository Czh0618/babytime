import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { classifyBotChatError, deleteBotMemoryApi, fetchBotFeed, getBotChatRecovery, manageBotMessagesApi, markBotFeedRead, sendBotChat } from "../src/lib/bot-service.ts";

test("重新打开后提交同文时，交互入口先区分重试和新操作", async context => {
  enableSync(context);
  const client = await import("../src/lib/bot-service.ts");
  const network = context.mock.method(globalThis, "fetch", async () => { throw new TypeError("响应丢失"); });
  await assert.rejects(client.sendBotChat("a", "刚喂奶90毫升"));
  const reloaded: typeof client = await import(new URL("../src/lib/bot-service.ts?recovered", import.meta.url).href);
  await assert.rejects(reloaded.sendBotChat("a", "刚喂奶90毫升", { requireChoice: true }), /待核实/);
  assert.equal(network.mock.callCount(), 1);
});

test("明确断网时没有发起新请求，本机可保存且不生成待核实凭证", async (context) => {
  enableSync(context);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: false } });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  const network = context.mock.method(globalThis, "fetch", async () => { throw new Error("不应联网"); });
  await assert.rejects(sendBotChat("b1", "刚刚换了尿布"), (error) => classifyBotChatError(error) === "not_sent");
  assert.equal(network.mock.callCount(), 0);
  assert.equal(await getBotChatRecovery("b1", "刚刚换了尿布"), undefined);
});

function enableSync(t: TestContext, sessionStorage?: Pick<Storage, "getItem" | "setItem" | "removeItem">) {
  const settings = new Map([["babytime.sync", JSON.stringify({ enabled: true, key: "test-family-key" })]]);
  const globals = {
    window: { isSecureContext: true, sessionStorage },
    localStorage: {
      getItem: (key: string) => settings.get(key) ?? null,
      setItem: (key: string, value: string) => { settings.set(key, value); },
      removeItem: (key: string) => { settings.delete(key); },
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  return settings;
}

test("未知请求在同文新操作后仍可恢复，离线与已删除回合不能当成未发送", async (t) => {
  const settings = enableSync(t);
  const client = await import("../src/lib/bot-service.ts");
  const ids: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    ids.push(JSON.parse(String(init.body)).requestId);
    if (ids.length === 1) return Response.json({ error: "服务异常" }, { status: 500 });
    if (ids.length === 3) return Response.json({ error: "回合已删除" }, { status: 409 });
    return Response.json({ syncNow: null });
  });
  const text = "刚喂了90毫升奶";
  await assert.rejects(client.sendBotChat("b-recovery", text), (error) => client.classifyBotChatError(error) === "unknown");
  assert.equal((await client.getBotChatRecovery("b-recovery", text))?.requestId, ids[0]);
  assert.equal(await client.getBotChatRecovery("other", text), undefined);
  await client.sendBotChat("b-recovery", text, { newOperation: true });
  assert.notEqual(ids[1], ids[0]);
  settings.set("babytime.sync", JSON.stringify({ enabled: false, key: "test-family-key" }));
  await assert.rejects(client.sendBotChat("b-recovery", text), (error) => client.classifyBotChatError(error) === "unknown");
  settings.set("babytime.sync", JSON.stringify({ enabled: true, key: "test-family-key" }));
  await assert.rejects(client.sendBotChat("b-recovery", text), (error) => client.classifyBotChatError(error) === "unknown");
  assert.equal(ids[2], ids[0]);
  assert.equal((await client.getBotChatRecovery("b-recovery", text))?.requestId, ids[0]);
  assert.doesNotMatch(JSON.stringify([...settings]), /刚喂了90毫升奶/);
});

test("明确未发送和首次确定拒绝可区分于超时和错误响应", async (t) => {
  const settings = enableSync(t);
  const client = await import("../src/lib/bot-service.ts");
  settings.set("babytime.sync", JSON.stringify({ enabled: false, key: "test-family-key" }));
  await assert.rejects(client.sendBotChat("b-not-sent", "刚喝了80毫升"), (error) => client.classifyBotChatError(error) === "not_sent");
  settings.set("babytime.sync", JSON.stringify({ enabled: true, key: "test-family-key" }));
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "不合法" }, { status: 400 }));
  await assert.rejects(client.sendBotChat("b-rejected", "刚喝了80毫升"), (error) => client.classifyBotChatError(error) === "rejected");
  assert.equal(await client.getBotChatRecovery("b-rejected", "刚喝了80毫升"), undefined);
});

test("多次同文操作均未知时可以分别选择原请求重试", async (t) => {
  enableSync(t);
  const client = await import("../src/lib/bot-service.ts");
  const ids: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    ids.push(JSON.parse(String(init.body)).requestId);
    if (ids.length <= 2) throw new TypeError("响应丢失");
    return Response.json({ syncNow: null });
  });
  const text = "刚喝了110毫升奶";
  await assert.rejects(client.sendBotChat("b-multiple", text));
  await assert.rejects(client.sendBotChat("b-multiple", text, { newOperation: true }));
  assert.deepEqual((await client.getBotChatRecoveries("b-multiple", text)).map((item) => item.requestId), ids);
  await client.sendBotChat("b-multiple", text, { requestId: ids[1] });
  assert.equal(ids[2], ids[1]);
  assert.deepEqual((await client.getBotChatRecoveries("b-multiple", text)).map((item) => item.requestId), [ids[0]]);
  await assert.rejects(client.sendBotChat("b-multiple", text, { requestId: "missing" }), /请求/);
  assert.equal(ids.length, 3);
});

test("旧会话中的未决凭证在查询时迁移到持久存储", async (t) => {
  const oldSession = new Map<string, string>();
  const settings = enableSync(t, {
    getItem: (key) => oldSession.get(key) ?? null,
    setItem: (key, value) => { oldSession.set(key, value); },
    removeItem: (key) => { oldSession.delete(key); },
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(["legacy-baby", "刚喝了90毫升奶"])));
  const key = "babytime.bot.pending." + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  oldSession.set(key, JSON.stringify({ requestId: "legacy-request", ts: 1 }));
  const client = await import("../src/lib/bot-service.ts");
  assert.equal((await client.getBotChatRecovery("legacy-baby", "刚喝了90毫升奶"))?.requestId, "legacy-request");
  assert.equal(JSON.parse(settings.get(key)!).requestId, "legacy-request");
  oldSession.clear();
  assert.equal((await client.getBotChatRecovery("legacy-baby", "刚喝了90毫升奶"))?.requestId, "legacy-request");
});

test("家庭助手复用此设备的模型，API 密钥仅发给模型服务，暂停后按规则发送", async (t) => {
  const settings = enableSync(t);
  const model = { baseUrl: "https://models.example.test/v1", apiKey: "private-ai-key", model: "family-model", enabled: true };
  settings.set("babytime.aiService", JSON.stringify(model));
  const messages = [{ role: "user", content: "整理今天的照护情况" }];
  const syncRequests: Array<Record<string, unknown>> = [];
  let modelCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const payload = JSON.parse(String(init.body));
    const authorization = new Headers(init.headers).get("authorization");
    if (url === "/sync/bot/chat") {
      assert.equal(authorization, "Bearer test-family-key");
      assert.doesNotMatch(JSON.stringify(payload), /private-ai-key|models\.example\.test|family-model/);
      syncRequests.push(payload);
      if (payload.useClientModel && !payload.modelResponse) {
        return Response.json({ modelRequest: { id: "round-a", messages, tools: [] } });
      }
      return Response.json({ syncNow: null });
    }
    assert.equal(url, `${model.baseUrl}/chat/completions`);
    assert.equal(authorization, `Bearer ${model.apiKey}`);
    assert.equal(payload.model, model.model);
    assert.deepEqual(payload.messages, messages);
    modelCalls++;
    return Response.json({ choices: [{ message: { content: "照护摘要" } }] });
  });

  await sendBotChat("baby-settings", "整理今天的照护情况");
  assert.equal(syncRequests[0]?.useClientModel, true);
  assert.equal(syncRequests[1]?.requestId, syncRequests[0]?.requestId);
  assert.deepEqual(syncRequests[1]?.modelResponse, { id: "round-a", reply: { content: "照护摘要", toolCalls: [] } });

  settings.set("babytime.aiService", JSON.stringify({ ...model, enabled: false }));
  await sendBotChat("baby-settings", "刚换了尿布");
  assert.equal(syncRequests[2]?.useClientModel, undefined);
  assert.equal(modelCalls, 1);
});

test("发送结果未知时复用请求标识，成功后再次发送同文使用新标识", async (t) => {
  enableSync(t);
  const sent: Array<{ babyId: string; text: string; requestId: string }> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    if (sent.length === 1) throw new TypeError("连接中断");
    return Response.json({ syncNow: null });
  });

  await assert.rejects(sendBotChat("baby-retry", "刚刚喝奶 80 毫升"), /连不上/);
  await sendBotChat("baby-retry", "现在几点");
  await sendBotChat("another-baby", "刚刚喝奶 80 毫升");
  await sendBotChat("baby-retry", "刚刚喝奶 80 毫升");
  await sendBotChat("baby-retry", "刚刚喝奶 80 毫升");

  assert.ok(sent[0]?.requestId);
  assert.notEqual(sent[1]?.requestId, sent[0].requestId);
  assert.notEqual(sent[2]?.requestId, sent[0].requestId);
  assert.deepEqual(sent[3], sent[0]);
  assert.ok(sent[4]?.requestId);
  assert.notEqual(sent[4].requestId, sent[0].requestId);
});

test("云端对话使用 50 秒超时，包含接收响应正文的时间", async (t) => {
  enableSync(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal: AbortSignal | undefined;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    signal = init.signal ?? undefined;
    markStarted();
    const body = new ReadableStream({
      start(controller) {
        signal?.addEventListener("abort", () => controller.error(signal?.reason), { once: true });
      },
    });
    return new Response(body);
  });

  const request = sendBotChat("baby-timeout", "今天喂了几次奶");
  const rejected = assert.rejects(request, (error) => error instanceof Error && /超时/.test(error.message) && classifyBotChatError(error) === "unknown");
  await started;
  assert.ok(signal);

  t.mock.timers.tick(49_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  await rejected;
  assert.ok(await getBotChatRecovery("baby-timeout", "今天喂了几次奶"));
});

test("同一个标签页刷新后可重试未知结果，浏览器只暂存摘要和请求标识", async (t) => {
  const persisted = new Map<string, string>();
  enableSync(t, {
    getItem: (key) => persisted.get(key) ?? null,
    setItem: (key, value) => { persisted.set(key, value); },
    removeItem: (key) => { persisted.delete(key); },
  });
  const sent: Array<{ requestId: string }> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    if (sent.length === 1) throw new TypeError("连接中断");
    return Response.json({ syncNow: null });
  });
  const text = "刚刚喝奶 90 毫升";
  await assert.rejects(sendBotChat("baby-session", text));
  assert.equal(persisted.size, 1);
  assert.equal(JSON.parse([...persisted.values()][0]!).requestId, sent[0]!.requestId);
  assert.match([...persisted.keys()][0]!, /^babytime\.bot\.pending\.[a-f0-9]{64}$/);

  const reloadedUrl = new URL("../src/lib/bot-service.ts?reloaded", import.meta.url);
  const reloaded: typeof import("../src/lib/bot-service.ts") = await import(reloadedUrl.href);
  await reloaded.sendBotChat("baby-session", text);
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(persisted.size, 0);
});

test("模型回复发出后如果结果未知，刷新再遇断网也会提示重试同一条消息", async (t) => {
  const persisted = new Map<string, string>();
  const settings = enableSync(t, {
    getItem: (key) => persisted.get(key) ?? null,
    setItem: (key, value) => { persisted.set(key, value); },
    removeItem: (key) => { persisted.delete(key); },
  });
  settings.set("babytime.aiService", JSON.stringify({
    baseUrl: "https://models.example.test/v1", apiKey: "test-ai-key", model: "test-model", enabled: true,
  }));
  const sent: Array<{ requestId: string; modelResponse?: unknown }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.startsWith("https://models.example.test/")) {
      return Response.json({ choices: [{ message: { content: "记好了" } }] });
    }
    sent.push(JSON.parse(String(init.body)));
    if (sent.length === 1) return Response.json({ modelRequest: { id: "a", messages: [], tools: [] } });
    if (sent.length < 4) throw new TypeError("连接中断");
    return Response.json({ syncNow: null });
  });

  const text = "刚喝了 90 毫升奶";
  await assert.rejects(sendBotChat("baby-model-retry", text), /重试同一条消息/);
  assert.ok(sent[1]?.modelResponse);
  assert.doesNotMatch([...persisted.values()].join(""), /记好了|test-ai-key|刚喝了/);
  const reloadedUrl = new URL("../src/lib/bot-service.ts?model-retry", import.meta.url);
  const reloaded: typeof import("../src/lib/bot-service.ts") = await import(reloadedUrl.href);
  await assert.rejects(reloaded.sendBotChat("baby-model-retry", text), /重试同一条消息/);
  await reloaded.sendBotChat("baby-model-retry", text);
  assert.deepEqual(sent.map((request) => request.requestId), Array(4).fill(sent[0]?.requestId));
  assert.equal(persisted.size, 0);
});

test("服务端 4xx 拒绝时清理暂存标识，业务 404 透传服务端错误信息", async (t) => {
  const persisted = new Map<string, string>();
  enableSync(t, {
    getItem: (key) => persisted.get(key) ?? null,
    setItem: (key, value) => { persisted.set(key, value); },
    removeItem: (key) => { persisted.delete(key); },
  });
  const sent: Array<{ requestId: string }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.includes("/sync/bot/memories/")) {
      return Response.json({ error: "找不到这条记忆。" }, { status: 404 });
    }
    sent.push(JSON.parse(String(init.body)));
    if (sent.length === 1) return Response.json({ error: "请求参数不正确。" }, { status: 400 });
    return Response.json({ syncNow: null });
  });

  await assert.rejects(sendBotChat("baby-4xx", "喝奶 100ml"), /请求参数不正确/);
  assert.equal(persisted.size, 0);
  await sendBotChat("baby-4xx", "喝奶 100ml");
  assert.notEqual(sent[1]?.requestId, sent[0]?.requestId);

  await assert.rejects(deleteBotMemoryApi("missing-id"), /找不到这条记忆/);
});

test("消息分类与归档分页参数完整传到服务端，兼容原有 limit 调用", async (t) => {
  enableSync(t);
  const queries: URL[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    queries.push(new URL(url, "https://babytime.test"));
    return Response.json({ babyId: "b1", messages: [], unread: 0, hasMore: false, nextCursor: null });
  });
  const cursor = '[1000,"id /?&"]';
  const response = await fetchBotFeed("b1", { state: "archived", category: "reports", limit: 30, before: cursor });
  assert.deepEqual(Object.fromEntries(queries[0]!.searchParams), { babyId: "b1", limit: "30", state: "archived", category: "reports", before: cursor });
  assert.equal(response.hasMore, false);
  assert.equal(response.nextCursor, null);
  await fetchBotFeed("b1", 10);
  assert.deepEqual(Object.fromEntries(queries[1]!.searchParams), { babyId: "b1", limit: "10" });
});

test("整理消息只提交明确 ID 与操作，已读只提交实际展示的消息", async (t) => {
  enableSync(t);
  const requests: Array<{ url: string; method?: string; body: unknown }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
    return Response.json({ ok: true, ids: ["m1", "m2"], operation: "archive", unread: 0 });
  });
  await manageBotMessagesApi("b1", ["m1", "m2"], "archive");
  await markBotFeedRead("b1", ["m1"]);
  assert.deepEqual(requests, [
    { url: "/sync/bot/messages/batch", method: "POST", body: { babyId: "b1", ids: ["m1", "m2"], operation: "archive" } },
    { url: "/sync/bot/feed/read", method: "POST", body: { babyId: "b1", ids: ["m1"] } },
  ]);
});

test("整理中的待确认或断网错误向界面抛出，不返回伪成功", async (t) => {
  enableSync(t);
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "请先确认或取消待确认草稿。" }, { status: 409 }));
  await assert.rejects(manageBotMessagesApi("b1", ["m1"], "delete"), (error: Error & { status?: number }) => error.status === 409 && /待确认/.test(error.message));
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("网络断开"); });
  await assert.rejects(manageBotMessagesApi("b1", ["m1"], "archive"), /连不上/);
});
