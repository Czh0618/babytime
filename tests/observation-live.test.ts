import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { effectScope } from "vue";
import { syncState } from "../src/lib/sync-service.ts";
import { useObservationLive } from "../src/lib/observation-live.ts";

const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const snapshot = (revision: string) => ({ serverTime: "2026-12-13T00:00:00Z", devices: [{
  id: "device", bindingVersion: 1, status: "active", installed: true, lastTestId: null,
  lastTestAt: null, lastReceivedAt: null, lastReceivedKind: null, revision,
}] });

function environment(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const win = Object.assign(new EventTarget(), { isSecureContext: true });
  const nav = { onLine: true };
  const values = new Map([["babytime.sync", JSON.stringify({ key: "a".repeat(32), enabled: true })]]);
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({ document: doc, window: win, navigator: nav, localStorage: storage })) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  const originalFetch = globalThis.fetch;
  syncState.value.configured = true;
  syncState.value.enabled = true;
  const scope = effectScope();
  t.after(() => {
    scope.stop();
    globalThis.fetch = originalFetch;
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    syncState.value.configured = false;
    syncState.value.enabled = false;
  });
  return { doc, win, nav, values, scope };
}

test("前台定期获取状态，隐藏和离线停止并在恢复时立即刷新", async t => {
  const { doc, win, nav, scope } = environment(t);
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    assert.equal(input, "/sync/observations/status");
    assert.equal(init?.method, "GET");
    return Response.json(snapshot(String(++calls)));
  };
  const live = scope.run(useObservationLive)!;
  await flush();
  assert.equal(live.connected.value, true);
  assert.equal(live.snapshot.value?.devices[0]?.revision, "1");
  t.mock.timers.tick(3000);
  await flush();
  assert.equal(calls, 2);
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(live.connected.value, false);
  t.mock.timers.tick(20_000);
  await flush();
  assert.equal(calls, 2);
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  await flush();
  assert.equal(calls, 3);
  nav.onLine = false;
  win.dispatchEvent(new Event("offline"));
  assert.equal(live.connected.value, false);
  t.mock.timers.tick(20_000);
  await flush();
  assert.equal(calls, 3);
  nav.onLine = true;
  win.dispatchEvent(new Event("online"));
  await flush();
  assert.equal(calls, 4);
});

test("失败后断开实时状态并退避，成功后恢复正常频率", async t => {
  const { scope } = environment(t);
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls <= 2) throw new Error("offline");
    return Response.json(snapshot("ok"));
  };
  const live = scope.run(useObservationLive)!;
  await flush();
  assert.equal(live.connected.value, false);
  t.mock.timers.tick(3000);
  await flush();
  assert.equal(calls, 1);
  t.mock.timers.tick(3000);
  await flush();
  assert.equal(calls, 2);
  t.mock.timers.tick(6000);
  await flush();
  assert.equal(calls, 2);
  t.mock.timers.tick(6000);
  await flush();
  assert.equal(calls, 3);
  assert.equal(live.connected.value, true);
  t.mock.timers.tick(3000);
  await flush();
  assert.equal(calls, 4);
});

test("请求不重叠，恢复前台后丢弃旧响应并补刷", async t => {
  const { doc, scope } = environment(t);
  let calls = 0;
  let release!: (value: Response) => void;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) return new Promise<Response>(resolve => { release = resolve; });
    return Response.json(snapshot("new"));
  };
  const live = scope.run(useObservationLive)!;
  void live.refresh();
  t.mock.timers.tick(3000);
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(calls, 1);
  release(Response.json(snapshot("old")));
  await flush();
  assert.equal(calls, 2);
  assert.equal(live.snapshot.value?.devices[0]?.revision, "new");
  assert.equal(live.connected.value, true);
});

test("注销及作用域销毁清理状态并隔离迟到响应", async t => {
  const { values, scope } = environment(t);
  let release!: (value: Response) => void;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Promise<Response>(resolve => { release = resolve; });
  };
  const live = scope.run(useObservationLive)!;
  values.delete("babytime.sync");
  syncState.value.enabled = false;
  assert.equal(live.connected.value, false);
  assert.equal(live.snapshot.value, null);
  release(Response.json(snapshot("old")));
  await flush();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(calls, 1);
  assert.equal(live.snapshot.value, null);
  scope.stop();
});


test("切换家庭密钥时立即清除旧状态并隔离旧请求", async t => {
  const { values, scope } = environment(t);
  let release!: (value: Response) => void;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) return Response.json(snapshot("first"));
    if (calls === 2) return new Promise<Response>(resolve => { release = resolve; });
    return Response.json(snapshot("new"));
  };
  const live = scope.run(useObservationLive)!;
  await flush();
  void live.refresh();
  values.set("babytime.sync", JSON.stringify({ key: "b".repeat(32), enabled: true }));
  release(Response.json(snapshot("old")));
  await flush();
  assert.equal(live.snapshot.value?.devices[0]?.revision, "new");
  assert.equal(live.connected.value, true);
  assert.equal(calls, 3);
});

test("卸载后清理监听和定时器，迟到响应不能恢复状态", async t => {
  const { win, scope } = environment(t);
  let release!: (value: Response) => void;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Promise<Response>(resolve => { release = resolve; });
  };
  const live = scope.run(useObservationLive)!;
  scope.stop();
  release(Response.json(snapshot("late")));
  await flush();
  win.dispatchEvent(new Event("online"));
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(calls, 1);
  assert.equal(live.snapshot.value, null);
  assert.equal(live.connected.value, false);
});

test("已连接后请求失败，旧快照不会继续标为实时", async t => {
  const { scope } = environment(t);
  let fail = false;
  globalThis.fetch = async () => {
    if (fail) throw new Error("offline");
    return Response.json(snapshot("last"));
  };
  const live = scope.run(useObservationLive)!;
  await flush();
  assert.equal(live.connected.value, true);
  fail = true;
  await live.refresh();
  assert.equal(live.connected.value, false);
  assert.equal(live.snapshot.value?.devices[0]?.revision, "last");
});
