import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createHandler, openStore } from "../server/sync.ts";
import { BotMessageManagementError, openBotStore } from "../server/bot/store.ts";
import { BotWriteConflict, cancelBotAction, confirmBotAction, undoBotAction } from "../server/bot/actions.ts";
import { handleBotChat } from "../server/bot/runtime.ts";
import type { BotChatResponse, BotMessage, BotMessageManagementResult } from "../server/bot/types.ts";

const NOW = new Date(2026, 11, 2, 12);
const KEY = "k".repeat(40);

function setup(path = ":memory:") {
  const store = openStore(path, () => NOW.getTime());
  const bot = openBotStore(store.db, () => NOW.getTime());
  store.push({ deviceId: "app", records: [], singletons: { profiles: [
    { id: "b1", name: "大宝", birthDate: "2026-01-01" },
    { id: "b2", name: "二宝", birthDate: "2026-10-01" },
  ] } });
  const deps = { botStore: bot, loadData: store.botData, pushRecords: (records: Parameters<typeof store.push>[0]["records"]) => store.push({ deviceId: "bot", records }) };
  return { store, bot, deps };
}

function status(expected: number) {
  return (error: unknown) => error instanceof BotMessageManagementError && error.status === expected;
}

async function startHttp() {
  const context = setup();
  const server = createServer(createHandler({ store: context.store, botStore: context.bot, key: KEY, allowHttp: true, clock: () => NOW.getTime() }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    ...context,
    request: (path: string, method = "GET", body?: unknown) => fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      context.store.close();
    },
  };
}

test("旧消息表增量迁移保留内容并可重复初始化", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`create table bot_messages (id text primary key, baby_id text not null, role text not null, content text not null,
    cards_json text, action_id text, source text not null default 'chat', meta_json text, created_ms integer not null, read_ms integer);
    insert into bot_messages values ('old', 'b1', 'assistant', '保留旧消息', '[]', null, 'chat', '{}', 100, null);`);
  const bot = openBotStore(db);
  assert.equal(bot.listMessages("b1")[0]?.content, "保留旧消息");
  assert.equal(bot.getMessage("old")?.archivedMs, null);
  assert.equal(bot.getMessage("old")?.deletedMs, null);
  assert.equal(openBotStore(db).listMessages("b1").length, 1);
  bot.manageMessages("b1", ["old"], "archive");
  assert.equal(openBotStore(db).listMessagePage("b1", { state: "archived" }).messages[0]?.content, "保留旧消息");
});

test("双字段游标稳定遍历相同时间消息，并发新消息不挤入后续旧页", (t) => {
  const { store, bot } = setup();
  t.after(() => store.close());
  for (const id of ["a", "b", "c", "d"]) bot.addMessage({ id, babyId: "b1", role: "assistant", content: id });
  store.db.exec("update bot_messages set created_ms = 100");
  const first = bot.listMessagePage("b1", { limit: 2 });
  assert.deepEqual(first.messages.map((message) => message.id), ["c", "d"]);
  assert.equal(first.hasMore, true);
  assert.ok(first.nextCursor);
  bot.addMessage({ id: "new", babyId: "b1", role: "assistant", content: "刚来" });
  const second = bot.listMessagePage("b1", { limit: 2, before: first.nextCursor });
  assert.deepEqual(second.messages.map((message) => message.id), ["a", "b"]);
  assert.equal(second.hasMore, false);
  assert.equal(second.nextCursor, null);
  for (const before of ["!", "", Buffer.from("[100]").toString("base64url"), Buffer.from('[null,"a"]').toString("base64url")])
    assert.throws(() => bot.listMessagePage("b1", { before }), status(400));
});

test("分类在分页前查询全部历史，兼容旧日报交接及损坏JSON元信息", (t) => {
  const { store, bot } = setup();
  t.after(() => store.close());
  const old = bot.addMessage({ id: "old-report", babyId: "b1", role: "assistant", content: "旧日报", source: "proactive", meta: { ruleKind: "daily_digest" } });
  for (let i = 0; i < 70; i++) bot.addMessage({ babyId: "b1", role: "user", content: `对话${i}` });
  assert.equal(bot.listMessagePage("b1", { category: "reports", limit: 1 }).messages[0]?.id, old.id);
  bot.addMessage({ id: "handoff", babyId: "b1", role: "assistant", content: "交接", source: "proactive", meta: { ruleKind: "handoff_summary" } });
  bot.addMessage({ id: "reminder", babyId: "b1", role: "assistant", content: "提醒", source: "proactive", meta: { ruleKind: "health_reminder" } });
  bot.addMessage({ id: "external", babyId: "b1", role: "assistant", content: "其他渠道", source: "external" });
  for (const [id, meta] of [["bad", "{broken"], ["null", "null"], ["array", "[]"], ["scalar", '"text"']] as const) {
    bot.addMessage({ id, babyId: "b1", role: "assistant", content: id });
    store.db.prepare("update bot_messages set meta_json = ? where id = ?").run(meta, id);
  }
  assert.deepEqual(bot.listMessagePage("b1", { category: "reports" }).messages.map((message) => message.id), ["old-report", "handoff"]);
  assert.deepEqual(bot.listMessagePage("b1", { category: "reminders" }).messages.map((message) => message.id), ["reminder"]);
  const chat = bot.listMessagePage("b1", { category: "chat", limit: 200 }).messages;
  assert.equal(chat.length, 75);
  for (const id of ["bad", "null", "array", "scalar"]) assert.deepEqual(chat.find((message) => message.id === id)?.meta, {});
  assert.ok(chat.some((message) => message.id === "external"));
});

test("归档立即标已读，恢复不制造未读，精确和旧版已读均排除归档删除消息", (t) => {
  const { store, bot } = setup();
  t.after(() => store.close());
  for (const id of ["a", "b", "c", "deleted"]) bot.addMessage({ id, babyId: "b1", role: "assistant", content: id });
  bot.addMessage({ id: "other", babyId: "b2", role: "assistant", content: "其他宝宝" });
  assert.equal(bot.manageMessages("b1", ["a"], "archive").unread, 3);
  const readAt = bot.getMessage("a")?.readMs;
  assert.ok(readAt != null);
  assert.equal(bot.listMessages("b1").some((message) => message.id === "a"), false);
  bot.manageMessages("b1", ["a"], "restore");
  assert.equal(bot.getMessage("a")?.readMs, readAt);
  assert.equal(bot.unreadByBaby().b1, 3);
  bot.manageMessages("b1", ["a"], "archive");
  bot.manageMessages("b1", ["deleted"], "delete");
  store.db.prepare("update bot_messages set read_ms = null, archived_ms = 0 where id = 'a'").run();
  store.db.prepare("update bot_messages set read_ms = null, deleted_ms = 0 where id = 'deleted'").run();
  assert.equal(bot.markMessagesRead("b1", ["b", "a", "deleted", "other"]), 1);
  assert.equal(bot.getMessage("a")?.readMs, null);
  assert.equal(bot.getMessage("deleted")?.readMs, null);
  assert.equal(bot.getMessage("other")?.readMs, null);
  assert.equal(bot.markRead("b1", NOW.getTime() + 1000), 1);
  assert.equal(bot.unreadByBaby().b1, undefined);
  assert.equal(bot.unreadByBaby().b2, 1);
  assert.deepEqual(bot.listMessagePage("b1", { state: "archived" }).messages.map((message) => message.id), ["a"]);
});

test("混合批次遇到待确认或跨宝宝目标整批拒绝，最大200条和状态约束生效", (t) => {
  const { store, bot } = setup();
  t.after(() => store.close());
  const normal = bot.addMessage({ babyId: "b1", role: "assistant", content: "普通消息" });
  const pending = bot.addMessage({ babyId: "b1", role: "assistant", content: "确认草稿" });
  const other = bot.addMessage({ babyId: "b2", role: "assistant", content: "其他宝宝" });
  bot.createAction({ messageId: pending.id, babyId: "b1", status: "pending", actionKind: "create", targetId: "draft", beforeJson: null, afterJson: "[]", summary: "待确认" });
  for (const operation of ["archive", "delete"] as const) {
    assert.throws(() => bot.manageMessages("b1", [normal.id, pending.id], operation), status(409));
    assert.equal(bot.getMessage(normal.id)?.archivedMs, null);
    assert.equal(bot.getMessage(normal.id)?.deletedMs, null);
    assert.throws(() => bot.manageMessages("b1", [normal.id, other.id], operation), status(404));
    assert.throws(() => bot.manageMessages("b1", [normal.id, "missing"], operation), status(404));
  }
  assert.throws(() => bot.manageMessages("b1", Array(201).fill(normal.id), "archive"), status(400));
  assert.throws(() => bot.manageMessages("b1", [], "delete"), status(400));
  assert.deepEqual(bot.manageMessages("b1", [normal.id, normal.id], "archive").ids, [normal.id]);
  bot.manageMessages("b1", [normal.id], "delete");
  assert.throws(() => bot.manageMessages("b1", [normal.id], "restore"), status(409));
  assert.throws(() => bot.manageMessages("b1", [normal.id], "archive"), status(409));
});

test("删除只清消息内容，保留照护记录记忆提醒与请求凭证，重启后旧请求仍409", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "babytime-message-delete-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "sync.db");
  let context = setup(path);
  t.after(() => context.store.close());
  const input = { babyId: "b1", text: "刚喝了90毫升奶", requestId: "saved-turn", now: NOW };
  const saved = await handleBotChat(input, context.deps);
  const memory = await handleBotChat({ babyId: "b1", text: "记住：习惯温奶", requestId: "memory-turn", now: NOW }, context.deps);
  context.bot.markRuleFired("b1", "daily_digest", "daily:2026-12-02", { hour: 21 });
  const originalData = structuredClone(context.store.botData());
  const originalMemories = context.bot.listMemories("b1");
  const originalRule = context.bot.getRule("b1", "daily_digest");
  const ids = [saved.assistantMessage.id, memory.assistantMessage.id];
  context.bot.manageMessages("b1", ids, "delete");
  const deletedAt = context.bot.getMessage(ids[0]!)?.deletedMs;
  context.bot.manageMessages("b1", ids, "delete");
  assert.equal(context.bot.getMessage(ids[0]!)?.deletedMs, deletedAt);
  for (const id of ids) {
    const tombstone = context.bot.getMessage(id)!;
    assert.equal(tombstone.content, "");
    assert.deepEqual(tombstone.cards, []);
    assert.deepEqual(tombstone.meta, {});
    assert.equal(tombstone.action, undefined);
  }
  assert.equal((context.store.db.prepare("select count(*) as count from bot_turns").get() as { count: number }).count, 2);
  assert.deepEqual(context.store.botData(), originalData);
  assert.deepEqual(context.bot.listMemories("b1"), originalMemories);
  assert.deepEqual(context.bot.getRule("b1", "daily_digest"), originalRule);
  await assert.rejects(handleBotChat(input, context.deps), (error: unknown) => error instanceof BotWriteConflict && /已删除/.test(error.message));
  context.store.close();
  context = setup(path);
  await assert.rejects(handleBotChat(input, context.deps), (error: unknown) => error instanceof BotWriteConflict && /已删除/.test(error.message));
  assert.deepEqual(context.store.botData(), originalData);
});

test("墓碑epoch0使旧confirm、cancel、undo入口全部失效且不碰照护记录", async (t) => {
  const { store, bot, deps } = setup();
  t.after(() => store.close());
  const saved = await handleBotChat({ babyId: "b1", text: "刚喝了90毫升奶", now: NOW }, deps);
  const draft = await handleBotChat({ babyId: "b1", text: "刚测体温37.2度", now: NOW }, deps);
  assert.equal(draft.assistantMessage.action?.status, "pending");
  store.db.prepare("update bot_messages set deleted_ms = 0 where id in (?, ?)").run(saved.assistantMessage.id, draft.assistantMessage.id);
  const data = structuredClone(store.botData());
  const undo = undoBotAction(saved.assistantMessage.action!.id, deps);
  const confirm = confirmBotAction(draft.assistantMessage.action!.id, deps);
  const cancel = cancelBotAction(draft.assistantMessage.action!.id, bot);
  for (const result of [undo, confirm, cancel]) assert.equal(!result.ok && result.status, 409);
  assert.deepEqual(store.botData(), data);
  assert.equal(bot.getMessage(saved.assistantMessage.id)?.action, undefined);
});

test("归档回合重放携带当前归档状态，不进入活跃列表或重复写照护记录", async (t) => {
  const { store, bot, deps } = setup();
  t.after(() => store.close());
  const input = { babyId: "b1", text: "刚喝了90毫升奶", requestId: "archived-turn", now: NOW };
  const saved = await handleBotChat(input, deps);
  bot.manageMessages("b1", [saved.assistantMessage.id], "archive");
  const replayed = await handleBotChat(input, deps);
  assert.ok(replayed.assistantMessage.archivedMs != null);
  assert.equal(replayed.assistantMessage.id, saved.assistantMessage.id);
  assert.equal(bot.listMessagePage("b1").messages.some((message) => message.id === saved.assistantMessage.id), false);
  assert.equal(bot.listMessagePage("b1", { state: "archived" }).messages[0]?.id, saved.assistantMessage.id);
  assert.equal(store.botData().entries.length, 1);
  bot.manageMessages("b1", [saved.assistantMessage.id], "restore");
  assert.equal((await handleBotChat(input, deps)).assistantMessage.archivedMs, null);
  assert.equal(store.botData().entries.length, 1);
});

test("删除回合用户或助手任一消息均阻止旧请求重放，照护记录保持", async (t) => {
  const { store, bot, deps } = setup();
  t.after(() => store.close());
  for (const role of ["userMessage", "assistantMessage"] as const) {
    const input = { babyId: "b1", text: "刚喝了90毫升奶", requestId: `delete-${role}`, now: NOW };
    const saved = await handleBotChat(input, deps);
    const entries = structuredClone(store.botData().entries);
    bot.manageMessages("b1", [saved[role].id], "delete");
    await assert.rejects(handleBotChat(input, deps), (error: unknown) => error instanceof BotWriteConflict && /已删除/.test(error.message));
    assert.deepEqual(store.botData().entries, entries);
    assert.ok(bot.getTurn(input.requestId));
  }
});

test("模型历史排除归档删除内容，当前消息仍提供上下文", async (t) => {
  const { store, bot, deps } = setup();
  t.after(() => store.close());
  for (const id of ["archived", "deleted", "visible"]) bot.addMessage({ id, babyId: "b1", role: "assistant", content: `${id}-sentinel` });
  bot.manageMessages("b1", ["archived"], "archive");
  bot.manageMessages("b1", ["deleted"], "delete");
  await handleBotChat({ babyId: "b1", text: "解释一下照护记录", now: NOW }, {
    ...deps,
    chat: async (messages) => {
      const history = messages.map((message) => message.content).join("\n");
      assert.match(history, /visible-sentinel/);
      assert.doesNotMatch(history, /archived-sentinel|deleted-sentinel/);
      return { content: "可以按时间整理。", toolCalls: [] };
    },
  });
});

test("HTTP筛选分页管理与已读协议，错误保持原消息，删除回合返回409", async (t) => {
  const context = await startHttp();
  t.after(context.close);
  const a = context.bot.addMessage({ babyId: "b1", role: "assistant", content: "第一条" });
  const b = context.bot.addMessage({ babyId: "b1", role: "assistant", content: "第二条" });
  const other = context.bot.addMessage({ babyId: "b2", role: "assistant", content: "其他宝宝" });
  const pageRes = await context.request("/sync/bot/feed?babyId=b1&limit=1");
  assert.equal(pageRes.status, 200);
  const page = await pageRes.json() as { messages: BotMessage[]; hasMore: boolean; nextCursor: string; unread: number };
  assert.equal(page.hasMore, true);
  assert.equal(page.messages[0]?.id, b.id);
  assert.equal(page.unread, 2);
  const older = await (await context.request(`/sync/bot/feed?babyId=b1&limit=1&before=${page.nextCursor}`)).json() as { messages: BotMessage[] };
  assert.equal(older.messages[0]?.id, a.id);
  for (const suffix of ["state=wrong", "category=wrong", "before=broken", "limit=0", "limit=abc"])
    assert.equal((await context.request(`/sync/bot/feed?babyId=b1&${suffix}`)).status, 400);
  assert.equal((await context.request("/sync/bot/messages/batch", "POST", { babyId: "b1", ids: [a.id, other.id], operation: "delete" })).status, 404);
  assert.equal(context.bot.getMessage(a.id)?.deletedMs, null);
  assert.equal((await context.request("/sync/bot/messages/batch", "POST", { babyId: "b1", ids: [], operation: "delete" })).status, 400);
  const archived = await context.request("/sync/bot/messages/batch", "POST", { babyId: "b1", ids: [a.id], operation: "archive" });
  assert.equal(archived.status, 200);
  assert.deepEqual(await archived.json(), { ok: true, ids: [a.id], operation: "archive", unread: 1 } satisfies BotMessageManagementResult);
  const archivedFeed = await (await context.request("/sync/bot/feed?babyId=b1&state=archived")).json() as { messages: BotMessage[] };
  assert.equal(archivedFeed.messages[0]?.id, a.id);
  const marked = await (await context.request("/sync/bot/feed/read", "POST", { babyId: "b1", ids: [b.id] })).json() as { readCount: number };
  assert.equal(marked.readCount, 1);
  const input = { babyId: "b1", text: "刚喝了90毫升奶", requestId: "http-delete-turn" };
  const turn = await (await context.request("/sync/bot/chat", "POST", input)).json() as { assistantMessage: BotMessage };
  assert.equal((await context.request("/sync/bot/messages/batch", "POST", { babyId: "b1", ids: [turn.assistantMessage.id], operation: "delete" })).status, 200);
  assert.equal((await context.request("/sync/bot/chat", "POST", input)).status, 409);
  assert.equal(context.store.botData().entries.length, 1);
});

test("同宝宝模型回合执行中禁止整理，其他宝宝可整理，取消后解除限制", async (t) => {
  const context = await startHttp();
  t.after(context.close);
  const a = context.bot.addMessage({ babyId: "b1", role: "assistant", content: "当前宝宝" });
  const b = context.bot.addMessage({ babyId: "b2", role: "assistant", content: "其他宝宝" });
  const input = { babyId: "b1", text: "解释一下照护记录", requestId: "busy-turn", useClientModel: true };
  const pending = await (await context.request("/sync/bot/chat", "POST", input)).json() as BotChatResponse;
  assert.ok("modelRequest" in pending);
  try {
    assert.equal((await context.request("/sync/bot/messages/batch", "POST", { babyId: "b1", ids: [a.id], operation: "archive" })).status, 409);
    assert.equal(context.bot.getMessage(a.id)?.archivedMs, null);
    assert.equal((await context.request("/sync/bot/messages/batch", "POST", { babyId: "b2", ids: [b.id], operation: "archive" })).status, 200);
  } finally {
    assert.equal((await context.request("/sync/bot/chat", "POST", { ...input, modelResponse: { id: pending.modelRequest.id, reply: null } })).status, 200);
  }
  assert.equal((await context.request("/sync/bot/messages/batch", "POST", { babyId: "b1", ids: [a.id], operation: "archive" })).status, 200);
});
