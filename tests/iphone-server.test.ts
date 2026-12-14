import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { observationHarness } from "./observation-harness.ts";

const at = "2026-12-12T11:59:00Z";
const issue = (h: Awaited<ReturnType<typeof observationHarness>>, id: string, bindingVersion = 1) => h.call(`/sync/observations/devices/${id}/iphone`, "POST", { timeZone: "Asia/Shanghai", bindingVersion });
const send = (h: Awaited<ReturnType<typeof observationHarness>>, token: string, signal = "", occurredAt = at) => h.call("/sync/observations/iphone", "POST", { signal, occurredAt }, token);

test("iPhone 凭证仅保存哈希，首次合法使用激活，新安装激活才替换旧安装", async () => {
  const h = await observationHarness();
  try {
    const { device, token: deviceToken } = await h.pair();
    const first = await issue(h, device.id);
    assert.equal(first.status, 200);
    assert.equal(Date.parse(first.body.expiresAt), Date.parse("2026-12-12T12:15:00Z"));
    assert.notEqual(first.body.token, deviceToken);
    assert.equal((await h.call("/sync/observations/status")).body.devices[0].installed, false);
    assert.equal((await send(h, first.body.token, "invalid")).status, 400);
    assert.equal((await send(h, first.body.token)).status, 200);
    assert.equal((await h.call("/sync/observations/status")).body.devices[0].installed, true);
    const second = await issue(h, device.id);
    assert.equal((await send(h, first.body.token)).status, 200);
    assert.equal((await send(h, second.body.token)).status, 200);
    assert.equal((await send(h, first.body.token)).status, 401);
    assert.equal((await h.call("/sync/observations/devices", "GET", undefined, second.body.token)).status, 401);
    assert.equal((await h.call("/sync/observations", "POST", h.event(), second.body.token)).status, 401);
    const stored = JSON.stringify(h.store.db.prepare("select * from observation_iphone_credentials").all());
    assert.equal(stored.includes(first.body.token) || stored.includes(second.body.token), false);
  } finally { await h.close(); }
});

test("未激活凭证过期、暂停和换绑后不可复用，未使用新凭证不影响旧安装", async () => {
  const h = await observationHarness();
  try {
    const { device } = await h.pair();
    const first = await issue(h, device.id);
    await send(h, first.body.token);
    const second = await issue(h, device.id);
    h.advance(15 * 60_000);
    assert.equal((await send(h, second.body.token)).status, 401);
    assert.equal((await send(h, first.body.token)).status, 200);
    await h.call(`/sync/observations/devices/${device.id}`, "PATCH", { status: "paused" });
    await h.call(`/sync/observations/devices/${device.id}`, "PATCH", { status: "active" });
    assert.equal((await send(h, first.body.token)).status, 401);
    const third = await issue(h, device.id);
    await send(h, third.body.token);
    await h.call(`/sync/observations/devices/${device.id}`, "PATCH", { babyId: "baby-b" });
    assert.equal((await send(h, third.body.token)).status, 401);
    assert.equal((await issue(h, device.id)).status, 409);
  } finally { await h.close(); }
});

test("测试回执隔离事件和候选，原样保存 testId 并支持其他设备", async () => {
  const h = await observationHarness();
  try {
    const { device, token } = await h.pair();
    const iphone = await issue(h, device.id);
    const testId = `test-${randomUUID()}`;
    const before = (await h.call("/sync/observations/status")).body.devices[0];
    assert.equal((await send(h, iphone.body.token, testId)).status, 200);
    const after = (await h.call("/sync/observations/status")).body.devices[0];
    assert.equal(after.lastTestId, testId);
    assert.equal(after.lastTestAt, "2026-12-12T12:00:00.000Z");
    assert.equal(after.lastReceivedAt, null);
    assert.equal(after.lastReceivedKind, null);
    assert.notEqual(after.revision, before.revision);
    assert.equal((await h.call("/sync/observations/candidates")).body.candidates.length, 0);
    assert.equal(h.store.db.prepare("select count(*) as n from observation_events").get()?.n, 0);
    const eventId = randomUUID();
    assert.equal((await h.call("/sync/observations", "POST", { ...h.event(eventId), kind: "test", data: {} }, token)).status, 200);
    assert.equal((await h.call("/sync/observations/status")).body.devices[0].lastTestId, eventId);
    assert.equal(h.store.db.prepare("select count(*) as n from observation_events").get()?.n, 0);
  } finally { await h.close(); }
});

test("哭声按设备和时间并发幂等，校验时间且状态跟踪候选处理", async () => {
  const h = await observationHarness();
  try {
    const { device } = await h.pair();
    const iphone = await issue(h, device.id);
    for (const bad of ["2026-02-30T11:59:00Z", "2026-12-12T12:00:06Z", "2026-12-12T11:59Z", "2026-12-12T11:59:00"]) assert.equal((await send(h, iphone.body.token, "cry", bad)).status, 400);
    const results = await Promise.all(Array.from({ length: 6 }, () => send(h, iphone.body.token, "cry")));
    assert.deepEqual(results.map(item => item.status).sort(), [200, 200, 200, 200, 200, 201]);
    assert.equal(new Set(results.map(item => item.body.id)).size, 1);
    const candidates = (await h.call("/sync/observations/candidates")).body.candidates;
    assert.equal(candidates.length, 1);
    const status = (await h.call("/sync/observations/status")).body.devices[0];
    assert.equal(status.lastReceivedKind, "sound");
    assert.equal(status.lastReceivedAt, "2026-12-12T12:00:00.000Z");
    await h.call(`/sync/observations/candidates/${candidates[0].id}/resolve`, "POST", { version: candidates[0].version, operationId: "ignore", decision: "ignore" });
    assert.notEqual((await h.call("/sync/observations/status")).body.devices[0].revision, status.revision);
  } finally { await h.close(); }
});

test("同一哭声的等价时区时间幂等，iPhone 测试与哭声均允许 5 秒内时钟偏差并拒绝超出范围的未来时间", async () => {
  const h = await observationHarness();
  try {
    const { device } = await h.pair();
    const { body: { token } } = await issue(h, device.id);
    const first = await send(h, token, "cry", "2026-12-12T19:59:00+08:00");
    const second = await send(h, token, "cry", "2026-12-12T11:59:00.000Z");
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(first.body.id, second.body.id);
    assert.equal((await send(h, token, `test-${randomUUID()}`, "2026-12-12T12:00:05.000Z")).status, 200);
    assert.equal((await send(h, token, `test-${randomUUID()}`, "2026-12-12T12:00:05.001Z")).status, 400);
    assert.equal((await send(h, token, "cry", "2026-12-12T12:00:05.000Z")).status, 201);
    assert.equal((await send(h, token, "cry", "2026-12-12T12:00:05.001Z")).status, 400);
  } finally { await h.close(); }
});

test("宝宝删档和重置清理已激活与待激活凭证", async () => {
  const h = await observationHarness();
  try {
    const { device } = await h.pair();
    const first = await issue(h, device.id);
    await send(h, first.body.token);
    const second = await issue(h, device.id);
    h.store.push({ deviceId: "family", singletons: { profiles: [{ id: "baby-b", name: "B", birthDate: "2025-01-01" }] } });
    h.router.reconcileProfiles();
    assert.equal((await send(h, first.body.token)).status, 401);
    assert.equal((await send(h, second.body.token)).status, 401);
    const other = await h.pair({ babyId: "baby-b" });
    const third = await issue(h, other.device.id);
    await send(h, third.body.token);
    h.router.reset();
    assert.equal((await send(h, third.body.token)).status, 401);
    assert.equal((await h.call("/sync/observations/status")).body.devices.length, 0);
  } finally { await h.close(); }
});

test("重新安装使用不同时区重试同一哭声仍返回原事件", async () => {
  const h = await observationHarness();
  try {
    const { device } = await h.pair();
    const first = await issue(h, device.id);
    const recorded = await send(h, first.body.token, "cry");
    const second = await h.call(`/sync/observations/devices/${device.id}/iphone`, "POST", { bindingVersion: 1, timeZone: "UTC" });
    const retried = await send(h, second.body.token, "cry");
    assert.equal(retried.status, 200);
    assert.equal(retried.body.id, recorded.body.id);
    assert.equal((await h.call("/sync/observations/candidates")).body.candidates.length, 1);
  } finally { await h.close(); }
});

test("旧数据库升级后状态包含当前绑定的最新已接收事件", async () => {
  const h = await observationHarness();
  try {
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", h.event(), token);
    h.store.db.exec("drop trigger observation_status_device_insert; drop trigger observation_status_device_update; drop trigger observation_status_event_insert; drop trigger observation_status_candidate_update; drop table observation_device_status");
    const { openObservationStore } = await import("../server/observations/store.ts");
    openObservationStore(h.store.db);
    const status = (await h.call("/sync/observations/status")).body.devices[0];
    assert.equal(status.lastReceivedAt, "2026-12-12T12:00:00.000Z");
    assert.equal(status.lastReceivedKind, "sound");
  } finally { await h.close(); }
});

test("授权校验绑定和时区，撤销后待激活凭证也失效", async () => {
  const h = await observationHarness();
  try {
    const { device, token } = await h.pair();
    assert.equal((await h.call(`/sync/observations/devices/${device.id}/iphone`, "POST", { bindingVersion: 1, timeZone: "Not/A_Zone" })).status, 400);
    assert.equal((await h.call(`/sync/observations/devices/${device.id}/iphone`, "POST", { bindingVersion: 2, timeZone: "UTC" })).status, 409);
    assert.equal((await h.call(`/sync/observations/devices/${device.id}/iphone`, "POST", { bindingVersion: 1, timeZone: "UTC" }, token)).status, 401);
    const pending = await issue(h, device.id);
    await h.call(`/sync/observations/devices/${device.id}`, "PATCH", { status: "revoked" });
    assert.equal((await send(h, pending.body.token)).status, 401);
    assert.equal((await issue(h, device.id)).status, 409);
  } finally { await h.close(); }
});

test("缺省信号仅测试连接，同一测试回执重放不刷新状态", async () => {
  const h = await observationHarness();
  try {
    const { device } = await h.pair();
    const { body: { token } } = await issue(h, device.id);
    assert.equal((await h.call("/sync/observations/iphone", "POST", { occurredAt: at }, token)).status, 200);
    const testId = `test-${randomUUID()}`;
    const responses = await Promise.all(Array.from({ length: 6 }, () => send(h, token, testId)));
    assert.ok(responses.every(result => result.status === 200 && result.body.testId === testId));
    const status = (await h.call("/sync/observations/status")).body.devices[0];
    h.advance(1000);
    await send(h, token, testId);
    const replay = (await h.call("/sync/observations/status")).body.devices[0];
    assert.equal(replay.lastTestAt, status.lastTestAt);
    assert.equal(replay.revision, status.revision);
    assert.equal(replay.lastReceivedAt, null);
    assert.equal(h.store.db.prepare("select count(*) as n from observation_events").get()?.n, 0);
  } finally { await h.close(); }
});

test("设备与 iPhone 凭证加密保存，支持按需查看、轮换与明确错误提示", async () => {
  const h = await observationHarness();
  try {
    const { device, token: deviceToken } = await h.pair();
    const rawDevices = JSON.stringify(h.store.db.prepare("select * from observation_devices").all());
    assert.equal(rawDevices.includes(deviceToken), false);
    const viewed = await h.call(`/sync/observations/devices/${device.id}/credential`);
    assert.equal(viewed.status, 200);
    assert.equal(viewed.body.token, deviceToken);
    assert.equal((await h.call(`/sync/observations/devices/${device.id}/credential`, "GET", undefined, deviceToken)).status, 401);

    const wrongEndpoint = await send(h, deviceToken);
    assert.equal(wrongEndpoint.status, 401);
    assert.match(wrongEndpoint.body.error, /通用设备凭证/);

    const emptyIphone = await h.call(`/sync/observations/devices/${device.id}/iphone`);
    assert.equal(emptyIphone.status, 200);
    assert.equal(emptyIphone.body.token, null);

    const issued = await issue(h, device.id);
    const pendingView = await h.call(`/sync/observations/devices/${device.id}/iphone`);
    assert.equal(pendingView.status, 200);
    assert.equal(pendingView.body.token, issued.body.token);
    assert.equal(pendingView.body.activated, false);
    assert.ok(pendingView.body.expiresAt);

    h.advance(15 * 60_000);
    const expiredSend = await send(h, issued.body.token);
    assert.equal(expiredSend.status, 401);
    assert.match(expiredSend.body.error, /已过期/);
    assert.equal((await h.call(`/sync/observations/devices/${device.id}/iphone`)).body.token, null);

    const fresh = await issue(h, device.id);
    assert.equal((await send(h, fresh.body.token)).status, 200);
    const activeView = await h.call(`/sync/observations/devices/${device.id}/iphone`);
    assert.equal(activeView.status, 200);
    assert.equal(activeView.body.token, fresh.body.token);
    assert.equal(activeView.body.activated, true);
    assert.equal(activeView.body.expiresAt, null);

    const rotated = await h.call(`/sync/observations/devices/${device.id}/credential/rotate`, "POST", {});
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.body.token, deviceToken);
    assert.equal((await h.call("/sync/observations", "POST", h.event("old"), deviceToken)).status, 401);
    assert.equal((await h.call("/sync/observations", "POST", h.event("new"), rotated.body.token)).status, 201);
    assert.equal((await h.call(`/sync/observations/devices/${device.id}/credential`)).body.token, rotated.body.token);
    assert.equal((await send(h, fresh.body.token)).status, 200);
  } finally { await h.close(); }
});

test("仅允许删除已撤销设备，清理设备与关联观察但保留已确认照护记录", async () => {
  const h = await observationHarness();
  try {
    h.store.push({
      deviceId: "family",
      records: [{
        kind: "entry", id: "sleep-1",
        payload: { id: "sleep-1", babyId: "baby-a", title: "睡着", note: "", capturedAt: "2026-12-12T10:00", tag: "", milestone: false, favorite: false, care: { kind: "sleep", sleepState: "asleep" } },
      }],
    });
    const { device } = await h.pair();
    const iphone = await issue(h, device.id);
    assert.equal((await send(h, iphone.body.token, "cry")).status, 201);
    const [candidate] = (await h.call("/sync/observations/candidates")).body.candidates;
    assert.equal((await h.call(`/sync/observations/candidates/${candidate.id}/resolve`, "POST", {
      version: candidate.version, operationId: "accept-1", decision: "accept",
      babyId: "baby-a", capturedAt: "2026-12-12T19:59", care: { kind: "sleep", sleepState: "awake" },
    })).status, 200);

    assert.equal((await h.call(`/sync/observations/devices/${device.id}`, "DELETE")).status, 409);
    assert.equal((await h.call(`/sync/observations/devices/${device.id}`, "PATCH", { status: "revoked" })).status, 200);
    assert.equal((await h.call(`/sync/observations/devices/${device.id}/credential`)).status, 409);

    const deleted = await h.call(`/sync/observations/devices/${device.id}`, "DELETE");
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.deleted, true);
    assert.equal((await h.call("/sync/observations/devices")).body.devices.length, 0);
    assert.equal((await h.call("/sync/observations/status")).body.devices.length, 0);
    assert.equal((await h.call("/sync/observations/candidates")).body.candidates.length, 0);
    assert.equal(h.store.db.prepare("select count(*) as n from observation_events").get()?.n, 0);
    const saved = h.store.botData().entries.find((item) => item.id === "sleep-1");
    assert.equal(saved?.care?.durationMinutes, 599);
  } finally { await h.close(); }
});
