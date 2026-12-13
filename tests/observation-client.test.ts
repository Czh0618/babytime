import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createObservationClient } from "../scripts/observation-client.ts";
import { observationHarness } from "./observation-harness.ts";

const token = "a".repeat(43);
const event = { eventId: "event-123", kind: "sound" as const, occurredAt: "2026-12-12T11:59:00Z", timeZone: "Asia/Shanghai", data: { sound: "cry" as const } };
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "babytime-observation-"));
  const dbPath = join(dir, "queue.sqlite");
  const config = { dbPath, serverUrl: "https://example.test", deviceId: "device-a", bindingVersion: 1, token };
  return { dir, dbPath, config, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("断网后重启，使用原事件编号和时间补传到真实观察路由", async () => {
  const s = setup();
  const server = await observationHarness();
  try {
    const paired = await server.pair();
    const config = { ...s.config, deviceId: paired.device.id, token: paired.token };
    const offline = createObservationClient({ ...config, fetch: async () => { throw new Error("offline"); } });
    offline.enqueue(event);
    assert.deepEqual(await offline.flush(), { sent: 0, pending: 1 });
    offline.close();
    const online = createObservationClient({ ...config, fetch: async (_url, init) => {
      const reply = await server.call("/sync/observations", "POST", JSON.parse(String(init?.body)), paired.token);
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    } });
    assert.deepEqual(await online.flush(), { sent: 1, pending: 0 });
    const row = server.store.db.prepare("select event_id,occurred_at,binding_version from observation_events").get();
    assert.equal(row?.event_id, "event-123");
    assert.equal(row?.occurred_at, "2026-12-12T11:59:00.000Z");
    assert.equal(row?.binding_version, 1);
    online.close();
  } finally { await server.close(); s.cleanup(); }
});

test("仅 200 或 201 且回执 id 为非空字符串时出队，异常保留", async () => {
  const s = setup();
  try {
    for (const [status, body, success] of [[202, '{"id":"ok"}', false], [200, '{}', false], [201, '{"id":""}', false], [200, 'bad', false], [503, '{"id":"ok"}', false], [200, '{"id":"ok"}', true]] as const) {
      const client = createObservationClient({ ...s.config, fetch: async () => new Response(body, { status }) });
      if (!success && status === 202) client.enqueue(event);
      assert.deepEqual(await client.flush(), success ? { sent: 1, pending: 0 } : { sent: 0, pending: 1 });
      client.close();
    }
  } finally { s.cleanup(); }
});

test("设备、绑定版本、凭证或服务地址变化时禁止读取和投递旧队列", () => {
  const s = setup();
  try {
    const client = createObservationClient({ ...s.config });
    client.enqueue(event); client.close();
    for (const change of [{ deviceId: "device-b" }, { bindingVersion: 2 }, { token: "b".repeat(43) }, { serverUrl: "https://other.test" }]) {
      assert.throws(() => createObservationClient({ ...s.config, ...change }));
    }
    assert.equal(readFileSync(s.dbPath).includes(Buffer.from(token)), false);
  } finally { s.cleanup(); }
});

test("限制 HTTP 地址并拒绝重定向，不输出凭证或网络异常", async () => {
  const s = setup();
  try {
    for (const serverUrl of ["http://example.test", "http://localhost.example.test", "https://user:password@example.test", "https://example.test/path", "https://example.test/?secret=1"]) {
      assert.throws(() => createObservationClient({ ...s.config, serverUrl }));
    }
    let redirect: RequestRedirect | undefined;
    const client = createObservationClient({ ...s.config, serverUrl: "http://127.0.0.1:1234", fetch: async (_url, init) => {
      redirect = init?.redirect; throw new Error(token);
    } });
    client.enqueue(event);
    assert.deepEqual(await client.flush(), { sent: 0, pending: 1 });
    assert.equal(redirect, "error");
    client.close();
  } finally { s.cleanup(); }
});

test("无效或重复变更的输入不会污染队列，支持心跳", async () => {
  const s = setup();
  try {
    const sent: unknown[] = [];
    const client = createObservationClient({ ...s.config, fetch: async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return new Response('{"id":"receipt"}', { status: 201 }); } });
    assert.throws(() => client.enqueue({ ...event, kind: "heartbeat", data: { sound: "cry" } } as never));
    assert.throws(() => client.enqueue({ ...event, eventId: "bad id" }));
    assert.throws(() => client.enqueue({ ...event, timeZone: "invalid" }));
    client.enqueue(event);
    client.enqueue(event);
    assert.throws(() => client.enqueue({ ...event, occurredAt: "2026-12-12T11:58:00Z" }));
    client.enqueue({ eventId: "beat", kind: "heartbeat", occurredAt: "2026-12-12T11:59:01Z", timeZone: "UTC" });
    assert.deepEqual(await client.flush(), { sent: 2, pending: 0 });
    assert.deepEqual(sent, [{ ...event, bindingVersion: 1 }, { eventId: "beat", kind: "heartbeat", occurredAt: "2026-12-12T11:59:01Z", timeZone: "UTC", bindingVersion: 1 }]);
    client.close();
  } finally { s.cleanup(); }
});

test("投递前已持久化，且回执丢失后重试得到 200 不产生重复事件", async () => {
  const s = setup();
  const server = await observationHarness();
  try {
    const paired = await server.pair();
    let lost = true;
    const client = createObservationClient({ ...s.config, deviceId: paired.device.id, token: paired.token, fetch: async (_url, init) => {
      const db = new DatabaseSync(s.dbPath);
      assert.equal(db.prepare("select count(*) as count from observation_queue").get()?.count, 1);
      db.close();
      const reply = await server.call("/sync/observations", "POST", JSON.parse(String(init?.body)), paired.token);
      if (lost) { lost = false; throw new Error("response lost"); }
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    } });
    client.enqueue(event);
    assert.deepEqual(await client.flush(), { sent: 0, pending: 1 });
    assert.deepEqual(await client.flush(), { sent: 1, pending: 0 });
    assert.equal(server.store.db.prepare("select count(*) as count from observation_events").get()?.count, 1);
    client.close();
  } finally { await server.close(); s.cleanup(); }
});

test("拒绝不存在的日期，避免不可投递事件阻塞队列", () => {
  const s = setup();
  try {
    const client = createObservationClient(s.config);
    assert.throws(() => client.enqueue({ ...event, occurredAt: "2026-02-30T12:00:00Z" }));
    client.close();
  } finally { s.cleanup(); }
});

test("命令行进程可离线入队并在重启后通过本地服务补传", async () => {
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const s = setup();
  const received: Array<{ auth?: string; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    received.push({ auth: req.headers.authorization, body: JSON.parse(data) });
    res.writeHead(201, { "content-type": "application/json" });
    res.end('{"id":"local-receipt"}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = { ...process.env, OBSERVATION_DB: s.dbPath, OBSERVATION_SERVER: `http://127.0.0.1:${address.port}`, OBSERVATION_DEVICE_ID: "device-a", OBSERVATION_BINDING_VERSION: "1", OBSERVATION_TOKEN: token };
  const run = (command: string, input = "") => new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["scripts/observation-client.ts", command], { env });
    let out = "", err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.end(input);
  });
  try {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const offline = await run("enqueue", JSON.stringify(event));
    assert.equal(offline.code, 1);
    assert.deepEqual(JSON.parse(offline.out), { sent: 0, pending: 1 });
    assert.ok(!offline.out.includes(token) && !offline.err.includes(token));
    await new Promise<void>((resolve) => server.listen(address.port, "127.0.0.1", resolve));
    const online = await run("flush");
    assert.equal(online.code, 0);
    assert.deepEqual(JSON.parse(online.out), { sent: 1, pending: 0 });
    assert.deepEqual(received, [{ auth: `Bearer ${token}`, body: { ...event, bindingVersion: 1 } }]);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); s.cleanup(); }
});

test("真实本地重定向不会向目标发送设备凭证", async () => {
  const { createServer } = await import("node:http");
  const s = setup();
  let leaked = false;
  const target = createServer((_req, res) => { leaked = true; res.end(); });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const targetAddress = target.address();
  assert.ok(targetAddress && typeof targetAddress !== "string");
  const source = createServer((_req, res) => { res.writeHead(307, { location: `http://127.0.0.1:${targetAddress.port}/stolen` }); res.end(); });
  await new Promise<void>((resolve) => source.listen(0, "127.0.0.1", resolve));
  const sourceAddress = source.address();
  assert.ok(sourceAddress && typeof sourceAddress !== "string");
  try {
    const client = createObservationClient({ ...s.config, serverUrl: `http://127.0.0.1:${sourceAddress.port}` });
    client.enqueue(event);
    assert.deepEqual(await client.flush(), { sent: 0, pending: 1 });
    assert.equal(leaked, false);
    client.close();
  } finally {
    await Promise.all([new Promise<void>((resolve) => source.close(() => resolve())), new Promise<void>((resolve) => target.close(() => resolve()))]);
    s.cleanup();
  }
});
