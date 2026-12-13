import { test } from "node:test";
import assert from "node:assert/strict";
import { observationHarness } from "./observation-harness.ts";

test("设备凭证只可上报，重放稳定且冲突拒绝", async () => {
  const h = await observationHarness();
  try {
    const { device, token } = await h.pair();
    assert.ok(device.id && token);
    assert.equal((await h.call("/sync/observations/devices", "GET", undefined, token)).status, 401);
    const first = await h.call("/sync/observations", "POST", h.event(), token);
    assert.equal(first.status, 201);
    const replay = await h.call("/sync/observations", "POST", h.event(), token);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.id, first.body.id);
    assert.equal((await h.call("/sync/observations", "POST", { ...h.event(), data: { sound: "other" } }, token)).status, 409);
    assert.equal((await h.call("/sync/observations", "POST", { ...h.event("bad"), audio: "raw" }, token)).status, 400);
    assert.equal(h.store.botData().entries.length, 0);
  } finally { await h.close(); }
});

test("换绑、暂停和删档使旧绑定无法上报", async () => {
  const h = await observationHarness();
  try {
    const { device, token } = await h.pair();
    const rebound = await h.call(`/sync/observations/devices/${device.id}`, "PATCH", { babyId: "baby-b" });
    assert.equal(rebound.status, 200);
    assert.equal((await h.call("/sync/observations", "POST", h.event(), token)).status, 401);
    assert.equal((await h.call(`/sync/observations/devices/${device.id}`, "PATCH", { status: "paused" })).status, 200);
    assert.equal((await h.call("/sync/observations", "POST", { ...h.event(), bindingVersion: 2 }, rebound.body.token)).status, 403);
  } finally { await h.close(); }
});

test("心跳乱序形成覆盖缺口，无心跳来源覆盖未知", async () => {
  const h = await observationHarness();
  try {
    const { token } = await h.pair();
    const heartbeat = (id: string, occurredAt: string) => ({ ...h.event(id), kind: "heartbeat", occurredAt, data: {} });
    assert.equal((await h.call("/sync/observations", "POST", heartbeat("h2", "2026-12-12T11:59:00Z"), token)).status, 201);
    assert.equal((await h.call("/sync/observations", "POST", heartbeat("h1", "2026-12-12T11:54:00Z"), token)).status, 201);
    const devices = await h.call("/sync/observations/devices");
    assert.equal(devices.body.devices[0].gaps.length, 1);
    h.advance(180000);
    assert.equal((await h.call("/sync/observations/devices")).body.devices[0].coverage, "interrupted");
  } finally { await h.close(); }
});

test("过期证据清理后重放依旧幂等且不产生候选", async () => {
  const h = await observationHarness();
  try {
    const { token } = await h.pair();
    const first = await h.call("/sync/observations", "POST", h.event(), token);
    h.advance(91 * 86400000);
    assert.equal((await h.call("/sync/observations/cleanup", "POST", {})).body.cleared, 1);
    const replay = await h.call("/sync/observations", "POST", h.event(), token);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.id, first.body.id);
    const list = await h.call("/sync/observations/candidates");
    assert.equal(list.body.candidates.length, 1);
    assert.equal(list.body.candidates[0].status, "expired");
    assert.deepEqual(list.body.candidates[0].evidence, []);
  } finally { await h.close(); }
});

test("暂停和删除宝宝后上报失败，仍可撤销设备", async () => {
  const h = await observationHarness();
  try {
    const { device, token } = await h.pair();
    h.store.push({ deviceId: "family", singletons: { profiles: [{ id: "baby-b", name: "B", birthDate: "2025-01-01" }] } });
    assert.equal((await h.call("/sync/observations", "POST", h.event(), token)).status, 403);
    assert.equal((await h.call(`/sync/observations/devices/${device.id}`, "PATCH", { status: "revoked" })).status, 200);
    assert.equal((await h.call("/sync/observations", "POST", h.event(), token)).status, 403);
  } finally { await h.close(); }
});

test("设备换绑轮换凭证，旧设备密钥不能使用新版本上报", async () => {
  const h = await observationHarness();
  try {
    const { device, token } = await h.pair();
    const rebound = await h.call(`/sync/observations/devices/${device.id}`, "PATCH", { babyId: "baby-b" });
    assert.equal(rebound.status, 200);
    assert.ok(rebound.body.token && rebound.body.token !== token);
    assert.equal((await h.call("/sync/observations", "POST", { ...h.event(), bindingVersion: 2 }, token)).status, 401);
    assert.equal((await h.call("/sync/observations", "POST", { ...h.event(), bindingVersion: 2 }, rebound.body.token)).status, 201);
  } finally { await h.close(); }
});

test("重开数据库保留设备凭证、候选和上报幂等", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "observation-"));
  const path = join(dir, "db.sqlite");
  let first = await observationHarness(path);
  try {
    const { token } = await first.pair();
    const saved = await first.call("/sync/observations", "POST", first.event(), token);
    const event = first.event();
    await first.close();
    const second = await observationHarness(path);
    try {
      const replay = await second.call("/sync/observations", "POST", event, token);
      assert.equal(replay.status, 200);
      assert.equal(replay.body.id, saved.body.id);
      assert.equal((await second.call("/sync/observations/candidates")).body.candidates.length, 1);
    } finally { await second.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("拒绝无效和未来事件时间，乱序心跳按实际时刻维护状态", async () => {
  const h = await observationHarness();
  try {
    const { token } = await h.pair();
    for (const occurredAt of ["2026-02-30T11:00:00Z", "2026-12-12T12:00:01Z"]) {
      assert.equal((await h.call("/sync/observations", "POST", { ...h.event(occurredAt.replace(/\W/g, "")), occurredAt }, token)).status, 400);
    }
    const heartbeat = (eventId: string, occurredAt: string) => ({ ...h.event(eventId), kind: "heartbeat", occurredAt, data: {} });
    assert.equal((await h.call("/sync/observations", "POST", heartbeat("new", "2026-12-12T19:59:00+08:00"), token)).status, 201);
    assert.equal((await h.call("/sync/observations", "POST", heartbeat("old", "2026-12-12T11:54:00Z"), token)).status, 201);
    const device = (await h.call("/sync/observations/devices")).body.devices[0];
    assert.equal(Date.parse(device.lastHeartbeatAt), Date.parse("2026-12-12T11:59:00Z"));
    assert.equal(device.clockSkewMs, 60000);
    assert.equal(device.gaps.length, 1);
  } finally { await h.close(); }
});

test("并发重放同一事件只保存一份", async () => {
  const h = await observationHarness();
  try {
    const { token } = await h.pair();
    const results = await Promise.all(Array.from({ length: 8 }, () => h.call("/sync/observations", "POST", h.event(), token)));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 200, 200, 200, 200, 200, 200, 201]);
    assert.equal(new Set(results.map(result => result.body.id)).size, 1);
    assert.equal((await h.call("/sync/observations/candidates")).body.candidates.length, 1);
  } finally { await h.close(); }
});

test("换绑清除旧绑定的最后时间和时钟偏差，旧候选保留原宝宝", async () => {
  const h = await observationHarness();
  try {
    const { device, token } = await h.pair();
    await h.call("/sync/observations", "POST", h.event(), token);
    const changed = await h.call(`/sync/observations/devices/${device.id}`, "PATCH", { babyId: "baby-b" });
    assert.equal(changed.body.device.lastEventAt, null);
    assert.equal(changed.body.device.lastHeartbeatAt, null);
    assert.equal(changed.body.device.clockSkewMs, null);
    assert.equal((await h.call("/sync/observations/candidates")).body.candidates[0].babyId, "baby-a");
  } finally { await h.close(); }
});

test("旧库带偏移时间的心跳按实际时刻排序", async () => {
  const h = await observationHarness();
  try {
    const { device, token } = await h.pair();
    const heartbeat = (eventId: string, occurredAt: string) => ({ ...h.event(eventId), kind: "heartbeat", occurredAt, data: {} });
    await h.call("/sync/observations", "POST", heartbeat("old", "2026-12-12T11:54:00Z"), token);
    h.store.db.prepare("update observation_events set occurred_at=? where event_id='old'").run("2026-12-12T19:54:00+08:00");
    h.store.db.prepare("update observation_devices set last_heartbeat_at=? where id=?").run("2026-12-12T19:54:00+08:00", device.id);
    await h.call("/sync/observations", "POST", heartbeat("new", "2026-12-12T11:59:00Z"), token);
    const result = (await h.call("/sync/observations/devices")).body.devices[0];
    assert.equal(Date.parse(result.lastHeartbeatAt), Date.parse("2026-12-12T11:59:00Z"));
    assert.equal(result.gaps.length, 1);
  } finally { await h.close(); }
});
