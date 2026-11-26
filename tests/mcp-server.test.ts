import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { MCP_MAX_PER_MINUTE, createHandler, openStore } from "../server/sync.ts";
import { MCP_LEGACY, MCP_MODERN } from "../server/mcp.ts";

const KEY = "k".repeat(40);
const TOKEN = "m".repeat(40);
const NOW = new Date(2026, 10, 25, 15, 30).getTime();
const META = "io.modelcontextprotocol/";

type Json = Record<string, any>;

const care = (id: string, babyId: string, capturedAt: string, fields: Json, extra: Json = {}) => ({
  kind: "entry",
  id,
  payload: {
    id, babyId, capturedAt, favorite: false, milestone: false, tag: "照护",
    title: "小满的秘密标题", note: "奶奶说的悄悄话",
    care: { ...fields, sourceText: "小满喝了九十" },
    ...extra,
  },
});

async function harness(options: { token?: string; clock?: () => number } = {}) {
  const store = openStore(":memory:");
  store.push({
    deviceId: "A",
    records: [
      care("e1", "b1", "2026-11-25T09:00", { kind: "feeding", amountMl: 90, feedingMethod: "bottle-formula", food: "南瓜泥" }),
      care("e2", "b1", "2026-11-25T14:20", { kind: "diaper", diaper: "wet" }),
      care("e3", "b1", "2026-11-24T20:00", { kind: "feeding", amountMl: 120 }),
      care("e4", "b2", "2026-11-25T10:00", { kind: "feeding", amountMl: 60 }),
      care("e5", "b1", "2026-11-25T11:00", { kind: "feeding", amountMl: 200 }),
      care("e6", "b1", "2026-11-25T12:00", { kind: "feeding", amountMl: 300 }, { demo: true }),
      care("e7", "b1", "2026-11-25T13:00", { kind: "medicine", medicineName: "美林", dose: "2.5ml" }),
    ],
    singletons: {
      profiles: [
        { id: "b1", name: "小满", birthDate: "2026-07-13" },
        { id: "b2", name: "小禾", birthDate: "2025-01-02" },
      ],
    },
  });
  store.push({ deviceId: "A", records: [{ kind: "entry", id: "e5", deleted: true }] });
  const server = createServer(
    createHandler({
      store, key: KEY, mcpToken: options.token ?? TOKEN, allowHttp: true,
      clock: options.clock ?? (() => NOW),
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let nextId = 1;
  const send = (body: unknown, headers: Record<string, string> = {}, init: RequestInit = {}) =>
    fetch(`${base}/sync/mcp`, {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...init,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
    });
  /** 旧版客户端：握手之后的请求只带版本头。 */
  const legacy = async (method: string, params?: Json, version = MCP_LEGACY[1]!): Promise<Json> => {
    const response = await send(
      { jsonrpc: "2.0", id: nextId++, method, ...(params ? { params } : {}) },
      { "mcp-protocol-version": version },
    );
    return { status: response.status, ...((await response.json()) as Json) };
  };
  /** 新版客户端：每个请求自带版本与能力，并把方法名、工具名镜像进请求头。 */
  const modern = async (
    method: string,
    params: Json = {},
    tweak: { headers?: Record<string, string | undefined>; meta?: Json } = {},
  ): Promise<Json> => {
    const headers: Record<string, string | undefined> = {
      "mcp-protocol-version": MCP_MODERN,
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      ...tweak.headers,
    };
    const meta = {
      [`${META}protocolVersion`]: MCP_MODERN, [`${META}clientCapabilities`]: {}, ...tweak.meta,
    };
    const response = await send(
      { jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: meta } },
      Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined)) as Record<string, string>,
    );
    return { status: response.status, ...((await response.json()) as Json) };
  };
  return {
    base, send, legacy, modern,
    close() {
      server.close();
      store.close();
    },
  };
}

const text = (reply: Json) => JSON.parse(reply.result.content[0].text) as Json;

test("MCP 默认关闭；令牌与家庭密钥互不通用；令牌过短或与家庭密钥相同时拒绝启动", async () => {
  const store = openStore(":memory:");
  const off = createServer(createHandler({ store, key: KEY, allowHttp: true }));
  await new Promise<void>((resolve) => off.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(off.address() as AddressInfo).port}/sync/mcp`;
  assert.equal((await fetch(url, { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: "{}" })).status, 404);
  off.close();
  assert.throws(() => createHandler({ store, key: KEY, mcpToken: "short" }), /BABYTIME_MCP_TOKEN/);
  assert.throws(() => createHandler({ store, key: KEY, mcpToken: KEY }), /不能和家庭密钥相同/);
  store.close();

  const h = await harness();
  try {
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const missing = await h.send(ping, { authorization: "" });
    assert.equal(missing.status, 401);
    assert.equal(missing.headers.get("www-authenticate"), "Bearer");
    assert.equal((await h.send(ping, { authorization: `Bearer ${"x".repeat(40)}` })).status, 401);
    assert.equal((await h.send(ping, { authorization: `Bearer ${KEY}` })).status, 401);
    assert.equal((await h.send(ping)).status, 200);
    for (const path of ["/sync/push", "/sync/pull", "/sync/reset", "/sync/media/exists"]) {
      const response = await fetch(h.base + path, {
        method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "{}",
      });
      assert.equal(response.status, 401, path);
    }
  } finally {
    h.close();
  }
});

test("MCP 只接受 POST 和同源请求；坏 JSON、批量请求、空 id 都被拒", async () => {
  const h = await harness();
  try {
    for (const method of ["GET", "DELETE"]) {
      const response = await h.send(undefined, {}, { method, body: undefined });
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.get("allow"), "POST");
    }
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    assert.equal((await h.send(ping, { origin: "https://evil.example" })).status, 403);
    assert.equal((await h.send(ping, { origin: "null" })).status, 403);
    assert.equal((await h.send(ping, { origin: h.base })).status, 200);

    const bad = await h.send("{oops");
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as Json).error.code, -32700);
    for (const body of [[ping], { id: 1, method: "ping" }, { ...ping, id: null }, { jsonrpc: "2.0", id: 1 }]) {
      const response = await h.send(body);
      assert.equal(response.status, 400);
      assert.equal(((await response.json()) as Json).error.code, -32600);
    }
  } finally {
    h.close();
  }
});

test("旧版客户端：initialize 握手后列工具、调工具", async () => {
  const h = await harness();
  try {
    const init = await (
      await h.send({
        jsonrpc: "2.0", id: "init", method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      })
    ).json() as Json;
    assert.equal(init.id, "init");
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.deepEqual(init.result.capabilities, { tools: {} });
    assert.equal(init.result.serverInfo.name, "babytime");
    assert.equal(init.result.resultType, undefined);
    const newer = await (
      await h.send({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2099-01-01" } })
    ).json() as Json;
    assert.equal(newer.result.protocolVersion, MCP_LEGACY[0]);

    const ready = await h.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(ready.status, 202);
    assert.equal(await ready.text(), "");
    assert.deepEqual((await h.legacy("ping")).result, {});

    const list = await h.legacy("tools/list");
    assert.deepEqual(list.result.tools.map((tool: Json) => tool.name), ["query_records", "daily_stats", "list_profiles"]);
    assert.deepEqual(Object.keys(list.result), ["tools"]);
    for (const tool of list.result.tools) {
      assert.equal(tool.inputSchema.type, "object");
      assert.deepEqual(tool.annotations, { readOnlyHint: true });
    }
    assert.ok(list.result.tools[0].inputSchema.properties.profileId);
    assert.deepEqual(list.result.tools[0].inputSchema.required, ["kind"]);

    const call = await h.legacy("tools/call", { name: "query_records", arguments: { kind: "diaper" } });
    assert.equal(call.result.isError, false);
    assert.equal(call.result.resultType, undefined);
    assert.deepEqual(text(call).records, [{ ref: "r1", at: "2026-11-25T14:20", diaper: "wet" }]);
    // 不带版本头的老客户端按 2025-03-26 处理。
    const headerless = await (await h.send({ jsonrpc: "2.0", id: 9, method: "tools/list" })).json() as Json;
    assert.equal(headerless.result.tools.length, 3);

    const unknownTool = await h.legacy("tools/call", { name: "drop_table", arguments: {} });
    assert.equal(unknownTool.error.code, -32602);
    const refused = await h.legacy("tools/call", { name: "query_records", arguments: { kind: "medicine" } });
    assert.equal(refused.result.isError, true);
    assert.match(refused.result.content[0].text, /只能查/);
    const unknownMethod = await h.legacy("resources/list");
    assert.equal(unknownMethod.status, 200);
    assert.equal(unknownMethod.error.code, -32601);
    assert.equal((await h.legacy("tools/list", undefined, "2024-01-01")).error.code, -32022);
  } finally {
    h.close();
  }
});

test("新版客户端（2026-07-28）：无握手，每个请求自带版本；请求头与请求体不一致时拒绝", async () => {
  const h = await harness();
  try {
    const discover = await h.modern("server/discover");
    assert.equal(discover.status, 200);
    assert.equal(discover.result.resultType, "complete");
    assert.deepEqual(discover.result.supportedVersions, [MCP_MODERN, ...MCP_LEGACY]);
    assert.deepEqual(discover.result.capabilities, { tools: {} });
    assert.equal(discover.result._meta[`${META}serverInfo`].name, "babytime");
    assert.ok(discover.result.ttlMs >= 0);
    assert.equal(discover.result.cacheScope, "public");

    const list = await h.modern("tools/list");
    assert.equal(list.result.resultType, "complete");
    assert.equal(list.result.tools.length, 3);
    assert.ok(list.result.ttlMs >= 0);
    assert.equal(list.result.cacheScope, "public");

    const stats = await h.modern("tools/call", { name: "daily_stats", arguments: { days: 2 } });
    assert.equal(stats.result.resultType, "complete");
    assert.equal(stats.result.isError, false);
    assert.equal(text(stats).ageMonths, 4);
    assert.deepEqual(text(stats).days.map((day: Json) => [day.date, day.feeding, day.intakeMl]), [
      ["11-24", 1, 120], ["11-25", 1, 90],
    ]);
    const encoded = `=?base64?${Buffer.from("daily_stats").toString("base64")}?=`;
    assert.equal(
      (await h.modern("tools/call", { name: "daily_stats" }, { headers: { "mcp-name": encoded } })).status, 200,
    );

    const mismatch = (reply: Json) => [reply.status, reply.error.code];
    assert.deepEqual(mismatch(await h.modern("tools/list", {}, { headers: { "mcp-protocol-version": undefined } })), [400, -32020]);
    assert.deepEqual(mismatch(await h.modern("tools/list", {}, { headers: { "mcp-protocol-version": "2025-06-18" } })), [400, -32020]);
    assert.deepEqual(mismatch(await h.modern("tools/list", {}, { headers: { "mcp-method": undefined } })), [400, -32020]);
    assert.deepEqual(mismatch(await h.modern("tools/list", {}, { headers: { "mcp-method": "tools/call" } })), [400, -32020]);
    assert.deepEqual(mismatch(await h.modern("tools/call", { name: "daily_stats" }, { headers: { "mcp-name": undefined } })), [400, -32020]);
    assert.deepEqual(mismatch(await h.modern("tools/call", { name: "daily_stats" }, { headers: { "mcp-name": "query_records" } })), [400, -32020]);
    assert.deepEqual(mismatch(await h.modern("tools/list", {}, { meta: { [`${META}clientCapabilities`]: undefined } })), [400, -32602]);
    assert.deepEqual(mismatch(await h.modern("tools/list", {}, { meta: { [`${META}protocolVersion`]: undefined } })), [400, -32602]);

    const future = await h.modern("tools/list", {}, {
      headers: { "mcp-protocol-version": "2099-01-01" }, meta: { [`${META}protocolVersion`]: "2099-01-01" },
    });
    assert.deepEqual(mismatch(future), [400, -32022]);
    assert.deepEqual(future.error.data, { supported: [MCP_MODERN, ...MCP_LEGACY], requested: "2099-01-01" });
    assert.deepEqual(mismatch(await h.modern("ping")), [404, -32601]);
    assert.deepEqual(mismatch(await h.modern("resources/list")), [404, -32601]);
  } finally {
    h.close();
  }
});

test("MCP 工具结果只有时间和数量；已删除、示例和别的宝宝的记录不出现；多宝宝靠 profileId 区分", async () => {
  const h = await harness();
  try {
    const feeding = await h.legacy("tools/call", { name: "query_records", arguments: { kind: "feeding" } });
    assert.deepEqual(text(feeding).records, [
      { ref: "r1", at: "2026-11-25T09:00", amountMl: 90, feedingMethod: "bottle-formula" },
      { ref: "r2", at: "2026-11-24T20:00", amountMl: 120 },
    ]);
    const profiles = await h.legacy("tools/call", { name: "list_profiles" });
    assert.deepEqual(text(profiles).profiles, [
      { id: "b1", label: "宝宝 1", ageMonths: 4 },
      { id: "b2", label: "宝宝 2", ageMonths: 22 },
    ]);
    const second = await h.legacy("tools/call", { name: "query_records", arguments: { kind: "feeding", profileId: "b2" } });
    assert.deepEqual(text(second).records, [{ ref: "r1", at: "2026-11-25T10:00", amountMl: 60 }]);
    const stats = await h.legacy("tools/call", { name: "daily_stats", arguments: { days: 1, profileId: "b2" } });
    assert.equal(text(stats).ageMonths, 22);
    assert.equal(text(stats).days[0].intakeMl, 60);
    const nobody = await h.legacy("tools/call", { name: "daily_stats", arguments: { profileId: "b9" } });
    assert.equal(nobody.result.isError, true);
    assert.match(nobody.result.content[0].text, /list_profiles/);

    const everything = JSON.stringify([feeding, profiles, second, stats, await h.legacy("tools/list"), await h.modern("server/discover")]);
    assert.doesNotMatch(everything, /小满|小禾|悄悄话|秘密|南瓜泥|喝了九十|美林|2026-07-13|2025-01-02|birthDate|"name":"小/);
  } finally {
    h.close();
  }
});

test("MCP 每分钟有请求上限，下一分钟恢复；没通过鉴权的请求不占额度", async () => {
  let now = NOW;
  const h = await harness({ clock: () => now });
  try {
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    for (let index = 0; index < 5; index++) await h.send(ping, { authorization: "Bearer wrong" });
    for (let index = 0; index < MCP_MAX_PER_MINUTE; index++)
      assert.equal((await h.send(ping)).status, 200);
    const limited = await h.send(ping);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    now += 60_000;
    assert.equal((await h.send(ping)).status, 200);
  } finally {
    h.close();
  }
});
