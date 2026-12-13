import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createECDH, createPublicKey, verify } from "node:crypto";
import { runInNewContext } from "node:vm";
import { openBotStore } from "../server/bot/store.ts";

import * as deliveryModule from "../server/bot/delivery.ts";
import * as pushModule from "../server/bot/push.ts";
const key = createECDH("prime256v1");
key.generateKeys();
const subscription = (suffix = "one") => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${suffix}`, keys: { p256dh: key.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") } });

function setup(db: DatabaseSync, clock: () => number) {
  assert.ok(deliveryModule, "投递模块必须可用");
  const bot = openBotStore(db, clock);
  const delivery = deliveryModule.openDeliveryStore(db, clock);
  return { bot, delivery };
}

test("停用订阅清除服务端端点与密钥，重新订阅不会复活旧任务", () => {
  const db = new DatabaseSync(":memory:");
  const { bot, delivery } = setup(db, () => 1000);
  const sub = delivery.subscribe(subscription());
  const msg = bot.addMessage({ babyId: "baby", role: "assistant", content: "提醒", source: "proactive" });
  delivery.enqueue(msg.id, "baby", 9999);
  assert.equal(delivery.unsubscribe(sub.id), true);
  assert.equal(db.prepare("select count(*) as count from bot_push_subscriptions where endpoint=? or auth=?").get(sub.endpoint, sub.keys.auth)?.count, 0);
  delivery.subscribe(subscription());
  assert.equal(delivery.listDeliveries()[0]?.status, "cancelled");
  db.close();
});

test("投递入队与消息事务一致，并在重启后独立重试且幂等", async () => {
  const dir = mkdtempSync(join(tmpdir(), "baby-delivery-"));
  const path = join(dir, "db");
  let now = 1000;
  let db = new DatabaseSync(path);
  let { bot, delivery } = setup(db, () => now);
  const sub = delivery.subscribe(subscription());
  let messageId = "";
  assert.throws(() => bot.transaction(() => {
    const msg = bot.addMessage({ babyId: "baby", role: "assistant", content: "秘密", source: "proactive" });
    delivery.enqueue(msg.id, "baby", now + 100_000);
    throw new Error("rollback");
  }));
  assert.equal(delivery.listDeliveries().length, 0);
  bot.transaction(() => {
    const msg = bot.addMessage({ babyId: "baby", role: "assistant", content: "秘密", source: "proactive" });
    messageId = msg.id;
    delivery.enqueue(msg.id, "baby", now + 100_000);
    delivery.enqueue(msg.id, "baby", now + 100_000);
  });
  assert.equal(delivery.listDeliveries().length, 1);
  await delivery.dispatch(async () => { throw new Error("temporary"); });
  assert.equal(delivery.listDeliveries()[0]?.status, "pending");
  db.close();
  now += 60_000;
  db = new DatabaseSync(path);
  ({ bot, delivery } = setup(db, () => now));
  await delivery.dispatch(async (item) => { assert.equal(item.subscription.id, sub.id); });
  assert.equal(delivery.listDeliveries()[0]?.status, "sent");
  assert.equal(bot.listMessages("baby", 20).filter((m) => m.id === messageId).length, 1);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("已处理仅对正确宝宝生效并停止待发，重复处理不覆盖首次结果", async () => {
  let now = 1000;
  const db = new DatabaseSync(":memory:");
  const { bot, delivery } = setup(db, () => now);
  delivery.subscribe(subscription());
  const msg = bot.addMessage({ babyId: "baby", role: "assistant", content: "提醒", source: "proactive" });
  delivery.enqueue(msg.id, "baby", 10000);
  assert.equal(delivery.markProcessed("other", msg.id, "wrong"), false);
  assert.equal(delivery.markProcessed("baby", msg.id, "first"), true);
  now++;
  assert.equal(delivery.markProcessed("baby", msg.id, "second"), false);
  assert.deepEqual(delivery.getProcessed("baby", msg.id), { processedMs: 1000, processedBy: "first" });
  let sends = 0;
  await delivery.dispatch(async () => { sends++; });
  assert.equal(sends, 0);
  assert.equal(delivery.listDeliveries()[0]?.status, "cancelled");
  db.close();
});

test("取消订阅和过期任务均不会发送，失效订阅停止重试", async () => {
  let now = 1000;
  const db = new DatabaseSync(":memory:");
  const { bot, delivery } = setup(db, () => now);
  const one = delivery.subscribe(subscription("one"));
  delivery.subscribe(subscription("two"));
  const msg = bot.addMessage({ babyId: "baby", role: "assistant", content: "提醒", source: "proactive" });
  delivery.enqueue(msg.id, "baby", 2000);
  delivery.unsubscribe(one.id);
  await delivery.dispatch(async () => { throw new pushModule!.PushError(410); });
  assert.deepEqual(delivery.listDeliveries().map((d) => d.status).sort(), ["cancelled", "cancelled"]);
  const msg2 = bot.addMessage({ babyId: "baby", role: "assistant", content: "提醒", source: "proactive" });
  delivery.subscribe(subscription("three"));
  delivery.enqueue(msg2.id, "baby", 2000);
  now = 2000;
  await delivery.dispatch(async () => { assert.fail("过期任务不能发送"); });
  assert.equal(delivery.listDeliveries().at(-1)?.status, "cancelled");
  db.close();
});

test("推送只允许固定服务商地址并且默认关闭", async () => {
  assert.ok(pushModule, "推送模块必须可用");
  for (const endpoint of ["https://127.0.0.1/x", "http://fcm.googleapis.com/x", "https://fcm.googleapis.com.evil.example/x", "https://user@fcm.googleapis.com/x", "https://fcm.googleapis.com:444/x", "https://fcm.googleapis.com./x"]) {
    assert.throws(() => pushModule.validatePushSubscription({ ...subscription(), endpoint }));
  }
  let called = false;
  const push = pushModule.createWebPush({ transport: async () => { called = true; return 201; } });
  assert.equal(push.enabled, false);
  await assert.rejects(push.send(subscription()));
  assert.equal(called, false);
});

test("WebPush 使用有效 VAPID 签名且请求不含家庭数据", async () => {
  assert.ok(pushModule, "推送模块必须可用");
  const vapid = createECDH("prime256v1");
  vapid.generateKeys();
  const publicKey = vapid.getPublicKey().toString("base64url");
  const privateKey = vapid.getPrivateKey().toString("base64url");
  let headers: Record<string, string> = {};
  const push = pushModule.createWebPush({ enabled: true, publicKey, privateKey, subject: "mailto:admin@example.com", transport: async (endpoint, sentHeaders, body) => {
    assert.equal(endpoint, subscription().endpoint);
    headers = sentHeaders;
    assert.equal(body.length, 0);
    return 201;
  } });
  await push.send(subscription());
  assert.equal(headers.TTL, "0");
  const token = /^vapid t=([^,]+), k=/.exec(headers.Authorization)?.[1];
  assert.ok(token);
  const parts = token.split(".");
  const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString());
  assert.equal(payload.aud, "https://fcm.googleapis.com");
  const pub = vapid.getPublicKey();
  const keyObject = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") } });
  assert.equal(verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), { key: keyObject, dsaEncoding: "ieee-p1363" }, Buffer.from(parts[2]!, "base64url")), true);
});

test("Service Worker 忽略推送内容，只显示通用通知并打开固定入口", async () => {
  const handlers: Record<string, (event: any) => void> = {};
  const notices: unknown[] = [];
  const opened: string[] = [];
  const self = { addEventListener: (name: string, handler: (event: any) => void) => { handlers[name] = handler; }, registration: { showNotification: async (...args: unknown[]) => { notices.push(args); } }, clients: { matchAll: async () => [], openWindow: async (url: string) => { opened.push(url); } } };
  runInNewContext(readFileSync(new URL("../public/push-sw.js", import.meta.url), "utf8"), { self, URL });
  let pending: Promise<unknown> = Promise.resolve();
  handlers.push!({ data: { text: () => "家庭秘密" }, waitUntil: (p: Promise<unknown>) => { pending = p; } });
  await pending;
  assert.equal(JSON.stringify(notices).includes("家庭秘密"), false);
  handlers.notificationclick!({ notification: { close() {} }, waitUntil: (p: Promise<unknown>) => { pending = p; } });
  await pending;
  assert.deepEqual(opened, ["/#bot"]);
});

test("同一任务并发调度只领取一次，租约到期后可恢复", async () => {
  let now = 1000;
  const db = new DatabaseSync(":memory:");
  const { bot, delivery } = setup(db, () => now);
  delivery.subscribe(subscription());
  const msg = bot.addMessage({ babyId: "baby", role: "assistant", content: "提醒", source: "proactive" });
  delivery.enqueue(msg.id, "baby", 100000);
  let finish!: () => void;
  let sends = 0;
  const first = delivery.dispatch(async () => { sends++; await new Promise<void>((resolve) => { finish = resolve; }); });
  await delivery.dispatch(async () => { sends++; });
  assert.equal(sends, 1);
  now += 30001;
  await delivery.dispatch(async () => { sends++; });
  finish();
  await first;
  assert.equal(sends, 2);
  assert.equal(delivery.listDeliveries()[0]?.status, "sent");
  db.close();
});

test("可按浏览器保存的端点取消订阅并取消待发", async () => {
  const db = new DatabaseSync(":memory:");
  const { bot, delivery } = setup(db, () => 1000);
  delivery.subscribe(subscription());
  const msg = bot.addMessage({ babyId: "baby", role: "assistant", content: "提醒", source: "proactive" });
  delivery.enqueue(msg.id, "baby", 10000);
  assert.equal(delivery.unsubscribeEndpoint(subscription().endpoint), true);
  await delivery.dispatch(async () => { assert.fail("已取消订阅仍发送"); });
  assert.equal(delivery.listDeliveries()[0]?.status, "cancelled");
  db.close();
});

test("浏览器主动授权后订阅，服务端保存失败会撤销新订阅", async () => {
  const { enablePush } = await import("../src/lib/push.ts");
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const name of ["window", "navigator", "Notification"]) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  let unsubscribed = false;
  const local = { toJSON: () => subscription(), unsubscribe: async () => { unsubscribed = true; return true; } };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { isSecureContext: true, PushManager: {}, Notification: {} } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { serviceWorker: { register: async () => ({ pushManager: { getSubscription: async () => null, subscribe: async () => local } }) } } });
  Object.defineProperty(globalThis, "Notification", { configurable: true, value: { requestPermission: async () => "granted" } });
  try {
    await assert.rejects(enablePush(key.getPublicKey().toString("base64url"), async () => { throw new Error("offline"); }), /offline/);
    assert.equal(unsubscribed, true);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test("旧推送请求返回失效时，不撤销已重新注册的订阅", async () => {
  let now = 1000;
  const db = new DatabaseSync(":memory:");
  const { bot, delivery } = setup(db, () => now);
  const first = delivery.subscribe(subscription());
  const msg = bot.addMessage({ babyId: "baby", role: "assistant", content: "提醒", source: "proactive" });
  delivery.enqueue(msg.id, "baby", 100000);
  let fail!: () => void;
  const sending = delivery.dispatch(async () => { await new Promise<void>((_, reject) => { fail = () => reject(new pushModule.PushError(410)); }); });
  now++;
  delivery.unsubscribe(first.id);
  delivery.subscribe(subscription());
  fail();
  await sending;
  const next = bot.addMessage({ babyId: "baby", role: "assistant", content: "新提醒", source: "proactive" });
  assert.equal(delivery.enqueue(next.id, "baby", 100000), 1);
  db.close();
});

test("VAPID 公钥改变时拒绝复用旧浏览器订阅", async () => {
  const { enablePush } = await import("../src/lib/push.ts");
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const name of ["window", "navigator", "Notification"]) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  const old = createECDH("prime256v1");
  old.generateKeys();
  const local = { options: { applicationServerKey: old.getPublicKey() }, toJSON: () => subscription() };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { isSecureContext: true, PushManager: {}, Notification: {} } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { serviceWorker: { register: async () => ({ pushManager: { getSubscription: async () => local } }) } } });
  Object.defineProperty(globalThis, "Notification", { configurable: true, value: { requestPermission: async () => "granted" } });
  try {
    await assert.rejects(enablePush(key.getPublicKey().toString("base64url"), async () => {}), /公钥/);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test("通道关闭时保留待发任务，不触发重试", async () => {
  const { dispatchWebPush } = await import("../server/bot/channel.ts");
  const db = new DatabaseSync(":memory:");
  const { bot, delivery } = setup(db, () => 1000);
  delivery.subscribe(subscription());
  const msg = bot.addMessage({ babyId: "baby", role: "assistant", content: "提醒", source: "proactive" });
  delivery.enqueue(msg.id, "baby", 10000);
  assert.equal(await dispatchWebPush(delivery, pushModule.createWebPush()), 0);
  assert.equal(delivery.listDeliveries()[0]?.status, "pending");
  assert.equal(delivery.listDeliveries()[0]?.attempts, 0);
  db.close();
});

test("服务器暂时不可达时仍能取消当前浏览器的推送订阅", async context => {
  const { disablePush } = await import("../src/lib/push.ts");
  let unsubscribed = false;
  const subscription = { endpoint: "https://web.push.apple.com/test", unsubscribe: async () => { unsubscribed = true; return true; } };
  const globals = {
    window: { isSecureContext: true, PushManager: {}, Notification: {} },
    navigator: { serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } }) } },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    context.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  await assert.rejects(disablePush(async () => { throw Error("离线"); }), /离线/);
  assert.equal(unsubscribed, true);
});

test("拒绝通知权限不创建浏览器订阅", async () => {
  const { enablePush } = await import("../src/lib/push.ts");
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const name of ["window", "navigator", "Notification"]) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  let registered = false;
  Object.defineProperty(globalThis, "window", { configurable: true, value: { isSecureContext: true, PushManager: {}, Notification: {} } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { serviceWorker: { register: async () => { registered = true; } } } });
  Object.defineProperty(globalThis, "Notification", { configurable: true, value: { requestPermission: async () => "denied" } });
  try {
    await assert.rejects(enablePush(key.getPublicKey().toString("base64url"), async () => {}), /权限/);
    assert.equal(registered, false);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
