import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  EXPIRED_PROPOSAL,
  MAX_CHAT_MESSAGES,
  applyLocalMessageOperation,
  cancelProposalMessage,
  clearAgentChats,
  confirmProposalMessage,
  groupFeedByDay,
  readAgentChat,
  resolveChoiceMessage,
  undoSavedMessage,
  writeAgentChat,
  type AgentMessage,
  type AgentMessageInput,
} from "../src/lib/agent-chat.ts";
import { MAX_MESSAGE_BATCH } from "../src/domain/message-management.ts";
import type { EditProposal } from "../src/domain/agent-edit.ts";

class MemoryStorage {
  map = new Map<string, string>();
  get length() { return this.map.size; }
  key(index: number) { return [...this.map.keys()][index] ?? null; }
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else Reflect.deleteProperty(globalThis, "localStorage");
});
function useStorage() {
  const memory = new MemoryStorage();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: memory });
  return memory;
}
const reply = (id: string, extra: Partial<Extract<AgentMessage, { kind: "reply" }>> = {}): AgentMessage => ({
  kind: "reply",
  id,
  from: "agent",
  text: `第 ${id} 条`,
  ...extra,
});

test("助手对话：按宝宝写入后原样读回，互不串", () => {
  useStorage();
  const chat = {
    messages: [
      { kind: "parent" as const, id: "1", from: "parent" as const, text: "上次喂奶几点", at: "2026-11-27T03:10" },
      reply("2", {
        cards: [{ kind: "feeding", title: "14:20 配方奶 90 ml", entryId: "e1" }],
        note: "本机直接算的",
        at: "2026-11-27T03:12",
      }),
    ],
    turns: [{ question: "上次喂奶几点", answer: "14:20。" }],
  };
  writeAgentChat("a", chat);
  assert.deepEqual(readAgentChat("a"), chat);
  assert.deepEqual(readAgentChat("b"), { messages: [], turns: [] });
});

test("助手对话：只留最近若干条和最近 6 轮；没确认的修改草稿不落盘", () => {
  const memory = useStorage();
  const messages: AgentMessage[] = Array.from({ length: MAX_CHAT_MESSAGES + 5 }, (_, index) => reply(String(index)));
  messages.push({
    kind: "proposal",
    id: "draft",
    from: "agent",
    text: "要改吗？",
    note: "查了喂奶",
    proposal: { before: "90", after: "120" } as EditProposal,
  });
  const turns = Array.from({ length: 9 }, (_, index) => ({ question: `q${index}`, answer: "a" }));
  writeAgentChat("a", { messages, turns });
  const saved = readAgentChat("a");
  assert.equal(saved.messages.length, MAX_CHAT_MESSAGES);
  assert.equal(saved.turns.length, 6);
  assert.equal(saved.turns[0]!.question, "q3");
  const draft = saved.messages.at(-1)!;
  assert.equal(draft.kind, "reply");
  assert.equal(draft.text, EXPIRED_PROPOSAL);
  assert.equal("proposal" in draft, false);
  assert.doesNotMatch([...memory.map.values()].join(""), /"proposal"|"before"/);
});

test("助手对话：旧版无 kind 格式无缝迁移，坏数据与坏单条被丢掉", () => {
  const memory = useStorage();
  for (const raw of ["{", "[]", "null", JSON.stringify({ messages: "x" })]) {
    memory.setItem("babytime.agentChat.a", raw);
    assert.deepEqual(readAgentChat("a"), { messages: [], turns: [] });
  }
  memory.setItem("babytime.agentChat.a", JSON.stringify({
    messages: [
      { id: "p1", from: "parent", text: "你好" },
      { id: "r1", from: "agent", text: "你好呀", note: "固定回复" },
      { id: "c1", from: "agent", text: "记还是问？", choiceFor: "喝了奶" },
      { id: "e1", from: "agent", text: "网络失败", failed: true, toClassic: true },
      { id: "bad-prop", from: "agent", text: "旧草稿", proposal: { before: "1", after: "2" } },
      { id: 1, from: "agent", text: "x" },
      { id: "bad-card", from: "agent", text: "x", cards: [{ kind: 1 }] },
    ],
    turns: [{ question: "q" }],
  }));
  assert.deepEqual(readAgentChat("a"), {
    messages: [
      { kind: "parent", id: "p1", from: "parent", text: "你好" },
      { kind: "reply", id: "r1", from: "agent", text: "你好呀", note: "固定回复" },
      { kind: "choice", id: "c1", from: "agent", text: "记还是问？", choiceFor: "喝了奶" },
      { kind: "error", id: "e1", from: "agent", text: "网络失败", toClassic: true },
    ],
    turns: [],
  });
});

test("助手对话：显式状态转移函数保持单向清晰且保留不变量", () => {
  const choice: AgentMessage = {
    kind: "choice",
    id: "1",
    from: "agent",
    text: "要记录还是提问？",
    choiceFor: "喝奶",
    at: "2026-12-01T04:00",
  };
  assert.deepEqual(resolveChoiceMessage(choice), {
    kind: "reply",
    id: "1",
    from: "agent",
    text: "要记录还是提问？",
    at: "2026-12-01T04:00",
  });

  const proposal: AgentMessage = {
    kind: "proposal",
    id: "2",
    from: "agent",
    text: "确认改为 120ml？",
    proposal: { before: "90", after: "120" } as EditProposal,
    at: "2026-12-01T04:01",
  };
  const confirmed = confirmProposalMessage(proposal, [{ kind: "feeding", title: "14:20 配方奶 120 ml" }]);
  assert.deepEqual(confirmed, {
    kind: "reply",
    id: "2",
    from: "agent",
    text: "已修改",
    cards: [{ kind: "feeding", title: "14:20 配方奶 120 ml" }],
    edited: true,
    at: "2026-12-01T04:01",
  });
  assert.deepEqual(undoSavedMessage(confirmed), {
    kind: "reply",
    id: "2",
    from: "agent",
    text: "已撤销这次修改。",
    at: "2026-12-01T04:01",
  });
  assert.deepEqual(cancelProposalMessage(proposal), {
    kind: "reply",
    id: "2",
    from: "agent",
    text: "已取消，没有修改。",
    at: "2026-12-01T04:01",
  });

  const inputCheck: AgentMessageInput = { kind: "error", from: "agent", text: "出错了", toClassic: true };
  assert.equal(inputCheck.kind, "error");
});

test("助手对话：按日期连续段分组，今天/昨天/跨年标签，旧消息归「更早」", () => {
  const today = "2026-12-01";
  const items = [
    { id: "old" },
    { id: "a", dayKey: "2026-11-30" },
    { id: "b", dayKey: today },
    { id: "c", dayKey: today },
    { id: "d", dayKey: "2025-11-25" },
  ];
  const groups = groupFeedByDay(items, today);
  assert.deepEqual(
    groups.map((group) => [group.key, group.label, group.items.map((item) => item.id)]),
    [
      ["earlier", "更早", ["old"]],
      ["2026-11-30", "昨天", ["a"]],
      [today, "今天", ["b", "c"]],
      ["2025-11-25", "2025年11月25日", ["d"]],
    ],
  );
  assert.deepEqual(groupFeedByDay([], today), []);
});

test("助手对话：非法时间戳读回时丢弃，合法时间戳保留", () => {
  const memory = useStorage();
  memory.setItem("babytime.agentChat.a", JSON.stringify({
    messages: [
      { id: "bad", from: "agent", text: "x", at: "昨天" },
      { id: "ok", from: "agent", text: "y", at: "2026-11-30" },
    ],
  }));
  assert.deepEqual(readAgentChat("a").messages, [
    { kind: "reply", id: "bad", from: "agent", text: "x" },
    { kind: "reply", id: "ok", from: "agent", text: "y", at: "2026-11-30" },
  ]);
});

test("助手对话：清空一个宝宝或全部，不碰别的本机设置；没有 localStorage 也不报错", () => {
  const memory = useStorage();
  memory.setItem("babytime.theme", "dark");
  writeAgentChat("a", { messages: [reply("1")], turns: [] });
  writeAgentChat("b", { messages: [reply("1")], turns: [] });
  clearAgentChats("a");
  assert.equal(readAgentChat("a").messages.length, 0);
  assert.equal(readAgentChat("b").messages.length, 1);
  writeAgentChat("b", { messages: [], turns: [] });
  assert.equal(memory.getItem("babytime.agentChat.b"), null);
  writeAgentChat("a", { messages: [reply("1")], turns: [] });
  clearAgentChats();
  assert.deepEqual([...memory.map.keys()], ["babytime.theme"]);
  Reflect.deleteProperty(globalThis, "localStorage");
  writeAgentChat("a", { messages: [reply("1")], turns: [] });
  assert.deepEqual(readAgentChat("a"), { messages: [], turns: [] });
});

test("本机消息归档/恢复/删除不改原对象，并清除模型上下文", () => {
  useStorage();
  const chat = {
    messages: [reply("one", { at: "2026-12-02T08:00" }), reply("two")],
    turns: [{ question: "私密旧问题", answer: "旧回答" }],
  };
  const snapshot = JSON.stringify(chat);
  const archived = applyLocalMessageOperation(chat, ["one", "one"], "archive", 0);
  assert.equal(archived.messages[0]!.archivedMs, 0);
  assert.equal(archived.messages[1], chat.messages[1]);
  assert.deepEqual(archived.turns, []);
  assert.equal(JSON.stringify(chat), snapshot);
  const repeated = applyLocalMessageOperation(archived, ["one"], "archive", 500);
  assert.equal(repeated.messages[0]!.archivedMs, 0);

  writeAgentChat("a", repeated);
  const saved = readAgentChat("a");
  assert.deepEqual(saved, repeated);
  const restored = applyLocalMessageOperation(saved, ["one"], "restore");
  assert.equal("archivedMs" in restored.messages[0]!, false);
  assert.equal(restored.messages[0]!.at, "2026-12-02T08:00");
  assert.deepEqual(applyLocalMessageOperation(restored, ["one"], "restore"), restored);

  const removed = applyLocalMessageOperation(chat, ["one"], "delete");
  writeAgentChat("a", removed);
  assert.deepEqual(readAgentChat("a"), { messages: [reply("two")], turns: [] });
  assert.equal(JSON.stringify(chat), snapshot);
});

test("本机消息管理先验证整个批次，缺失、待确认草稿和超量均不部分修改", () => {
  const chat = {
    messages: [reply("saved"), {
      kind: "proposal" as const,
      id: "pending",
      from: "agent" as const,
      text: "确认？",
      proposal: { before: "90", after: "120" } as EditProposal,
    }],
    turns: [{ question: "q", answer: "a" }],
  };
  const snapshot = JSON.stringify(chat);
  for (const operation of ["archive", "delete"] as const) {
    assert.throws(() => applyLocalMessageOperation(chat, ["saved", "pending"], operation), /先确认或取消/);
    assert.equal(JSON.stringify(chat), snapshot);
  }
  assert.throws(() => applyLocalMessageOperation(chat, ["saved", "unknown"], "archive"), /不存在/);
  assert.throws(() => applyLocalMessageOperation(chat, ["saved", "today"], "delete"), /不存在/);
  assert.throws(() => applyLocalMessageOperation(chat, [], "archive"), /请选择/);
  assert.throws(() => applyLocalMessageOperation(chat, ["saved"], "archive", NaN), /时间/);
  const many = Array.from({ length: MAX_MESSAGE_BATCH + 1 }, (_, index) => reply(`m${index}`));
  assert.throws(() => applyLocalMessageOperation({ messages: many, turns: [] }, many.map((message) => message.id), "delete"), /最多整理 200/);
  const allowed = applyLocalMessageOperation({ messages: many, turns: [] }, many.slice(0, MAX_MESSAGE_BATCH).map((message) => message.id), "delete");
  assert.deepEqual(allowed.messages.map((message) => message.id), [`m${MAX_MESSAGE_BATCH}`]);
  assert.equal(JSON.stringify(chat), snapshot);
});

test("本机消息归档和当前各保留最近 50 条，新增当前消息不会挤掉归档", () => {
  useStorage();
  const messages = Array.from({ length: MAX_CHAT_MESSAGES + 5 }, (_, index) => [
    reply(`active-${index}`),
    reply(`archived-${index}`, { archivedMs: index }),
  ]).flat();
  writeAgentChat("a", { messages, turns: [] });
  const saved = readAgentChat("a");
  assert.equal(saved.messages.length, MAX_CHAT_MESSAGES * 2);
  assert.deepEqual(saved.messages, messages.slice(10));
  assert.equal(saved.messages.filter((message) => message.archivedMs != null).length, MAX_CHAT_MESSAGES);
  const newer = Array.from({ length: 10 }, (_, index) => reply(`new-${index}`));
  writeAgentChat("a", { messages: [...saved.messages, ...newer], turns: [] });
  const next = readAgentChat("a");
  assert.deepEqual(
    next.messages.filter((message) => message.archivedMs != null),
    saved.messages.filter((message) => message.archivedMs != null),
  );
  assert.deepEqual(next.messages.slice(-10), newer);
  assert.equal(next.messages.length, MAX_CHAT_MESSAGES * 2);
});

test("本机归档字段往返支持旧格式与 epoch 零时间戳，坏字段不污染消息", () => {
  const memory = useStorage();
  memory.setItem("babytime.agentChat.a", JSON.stringify({ messages: [
    { id: "old", from: "parent", text: "旧消息", archivedMs: 0 },
    { kind: "reply", id: "null", from: "agent", text: "当前", archivedMs: null },
    { kind: "reply", id: "bad", from: "agent", text: "坏标记", archivedMs: "yesterday" },
    { kind: "error", id: "negative", from: "agent", text: "错误", archivedMs: -1 },
  ] }));
  assert.deepEqual(readAgentChat("a").messages, [
    { kind: "parent", id: "old", from: "parent", text: "旧消息", archivedMs: 0 },
    { kind: "reply", id: "null", from: "agent", text: "当前", archivedMs: null },
    { kind: "reply", id: "bad", from: "agent", text: "坏标记" },
    { kind: "error", id: "negative", from: "agent", text: "错误" },
  ]);
  const archivedChoice: AgentMessage = { kind: "choice", id: "choice", from: "agent", text: "记还是问？", choiceFor: "喝奶", archivedMs: 0 };
  assert.equal(resolveChoiceMessage(archivedChoice).archivedMs, 0);
  assert.equal(undoSavedMessage(reply("saved", { archivedMs: 0 })).archivedMs, 0);
});

test("本机写盘回执区分成功、存储不可用和失败，失败保留原持久化消息", () => {
  const memory = useStorage();
  const initial = { messages: [reply("one")], turns: [{ question: "q", answer: "a" }] };
  assert.equal(writeAgentChat("a", initial), true);
  const archived = applyLocalMessageOperation(initial, ["one"], "archive", 100);
  memory.setItem = () => { throw new DOMException("配额不足", "QuotaExceededError"); };
  assert.equal(writeAgentChat("a", archived), false);
  assert.deepEqual(readAgentChat("a"), initial);
  memory.removeItem = () => { throw new DOMException("存储拒绝访问", "SecurityError"); };
  assert.equal(writeAgentChat("a", { messages: [], turns: [] }), false);
  assert.deepEqual(readAgentChat("a"), initial);
  Reflect.deleteProperty(globalThis, "localStorage");
  assert.equal(writeAgentChat("a", initial), false);
});
