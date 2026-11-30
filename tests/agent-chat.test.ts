import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  EXPIRED_PROPOSAL,
  MAX_CHAT_MESSAGES,
  cancelProposalMessage,
  clearAgentChats,
  confirmProposalMessage,
  readAgentChat,
  resolveChoiceMessage,
  undoSavedMessage,
  writeAgentChat,
  type AgentMessage,
  type AgentMessageInput,
} from "../src/lib/agent-chat.ts";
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
      { kind: "parent" as const, id: "1", from: "parent" as const, text: "上次喂奶几点" },
      reply("2", { cards: [{ kind: "feeding", title: "14:20 配方奶 90 ml", entryId: "e1" }], note: "本机直接算的" }),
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
  const choice: AgentMessage = { kind: "choice", id: "1", from: "agent", text: "要记录还是提问？", choiceFor: "喝奶" };
  assert.deepEqual(resolveChoiceMessage(choice), { kind: "reply", id: "1", from: "agent", text: "要记录还是提问？" });

  const proposal: AgentMessage = {
    kind: "proposal",
    id: "2",
    from: "agent",
    text: "确认改为 120ml？",
    proposal: { before: "90", after: "120" } as EditProposal,
  };
  const confirmed = confirmProposalMessage(proposal, [{ kind: "feeding", title: "14:20 配方奶 120 ml" }]);
  assert.deepEqual(confirmed, {
    kind: "reply",
    id: "2",
    from: "agent",
    text: "已修改",
    cards: [{ kind: "feeding", title: "14:20 配方奶 120 ml" }],
    edited: true,
  });
  assert.deepEqual(undoSavedMessage(confirmed), {
    kind: "reply",
    id: "2",
    from: "agent",
    text: "已撤销这次修改。",
  });
  assert.deepEqual(cancelProposalMessage(proposal), {
    kind: "reply",
    id: "2",
    from: "agent",
    text: "已取消，没有修改。",
  });

  const inputCheck: AgentMessageInput = { kind: "error", from: "agent", text: "出错了", toClassic: true };
  assert.equal(inputCheck.kind, "error");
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
