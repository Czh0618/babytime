import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../server/sync.ts";
import { openBotStore } from "../server/bot/store.ts";
import {
  formatMemoriesForPrompt,
  MAX_MEMORIES_PER_SCOPE,
  parseExplicitMemoryCommand,
  saveMemoryEntry,
} from "../server/bot/memory.ts";

test("BotStore 读写消息、未读计数与动作流转", () => {
  let now = 1000;
  const store = openStore(":memory:", () => ++now);
  const bot = openBotStore(store.db, () => ++now);

  const u1 = bot.addMessage({ babyId: "b1", role: "user", content: "刚喝了90ml" });
  const a1 = bot.addMessage({
    babyId: "b1",
    role: "assistant",
    content: "已记下",
    source: "chat",
    read: false,
  });
  bot.addMessage({
    babyId: "b2",
    role: "assistant",
    content: "日报",
    source: "proactive",
    read: false,
  });

  assert.equal(u1.readMs !== null, true);
  assert.deepEqual(bot.unreadByBaby(), { b1: 1, b2: 1 });
  assert.equal(bot.markRead("b1", now + 100), 1);
  assert.deepEqual(bot.unreadByBaby(), { b2: 1 });

  const action = bot.createAction({
    messageId: a1.id,
    babyId: "b1",
    status: "pending",
    actionKind: "create",
    targetId: "e1",
    beforeJson: null,
    afterJson: JSON.stringify({ id: "e1" }),
    summary: "10:00 配方奶 90 ml",
  });
  const feed = bot.listMessages("b1", 20);
  assert.equal(feed.length, 2);
  assert.equal(feed[1]!.action?.id, action.id);
  assert.equal(feed[1]!.action?.status, "pending");

  const applied = bot.updateActionStatus(action.id, "applied");
  assert.equal(applied?.status, "applied");
  assert.ok(applied?.resolvedMs);
  store.close();
});

test("长期记忆支持作用域隔离、去重、数量上限与显式指令解析", () => {
  let now = 5000;
  const store = openStore(":memory:", () => ++now);
  const bot = openBotStore(store.db, () => ++now);

  const dup1 = saveMemoryEntry(bot, {
    babyId: "b1",
    category: "preference",
    scope: "baby",
    content: "常喝爱他美",
  });
  const dup2 = saveMemoryEntry(bot, {
    babyId: "b1",
    category: "preference",
    scope: "baby",
    content: "常喝爱他美",
  });
  assert.equal(dup1.ok && !dup1.deduplicated, true);
  assert.equal(dup2.ok && dup2.deduplicated, true);

  saveMemoryEntry(bot, {
    babyId: "b1",
    category: "family",
    scope: "family",
    content: "晚上爸爸拍嗝",
  });
  saveMemoryEntry(bot, {
    babyId: "b2",
    category: "routine",
    scope: "baby",
    content: "21点入睡",
  });

  const b1Memories = bot.listMemories("b1");
  assert.equal(b1Memories.length, 2);
  assert.equal(b1Memories.some((m) => m.content === "晚上爸爸拍嗝"), true);
  assert.equal(b1Memories.some((m) => m.content === "21点入睡"), false);

  const promptBlock = formatMemoriesForPrompt(b1Memories);
  assert.match(promptBlock, /照护偏好/);
  assert.match(promptBlock, /家庭分工/);

  for (let i = 0; i < MAX_MEMORIES_PER_SCOPE + 5; i++) {
    saveMemoryEntry(bot, {
      babyId: "b3",
      category: "preference",
      scope: "baby",
      content: `习惯 ${i}`,
    });
  }
  assert.equal(bot.listMemories("b3").filter((m) => m.scope === "baby").length, MAX_MEMORIES_PER_SCOPE);

  const cmd1 = parseExplicitMemoryCommand("记住：吃蛋黄后下巴有点红");
  assert.deepEqual(cmd1, { category: "allergy_food", scope: "baby", content: "吃蛋黄后下巴有点红" });
  const cmd2 = parseExplicitMemoryCommand("帮我记住：白天外婆带，晚上妈妈喂奶");
  assert.deepEqual(cmd2, { category: "family", scope: "family", content: "白天外婆带，晚上妈妈喂奶" });
  store.close();
});
