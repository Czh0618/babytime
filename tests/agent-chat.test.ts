import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  EXPIRED_PROPOSAL,
  MAX_CHAT_MESSAGES,
  clearAgentChats,
  readAgentChat,
  writeAgentChat,
  type AgentMessage,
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
const message = (id: string, extra: Partial<AgentMessage> = {}): AgentMessage => ({
  id, from: "agent", text: `第 ${id} 条`, ...extra,
});

test("助手对话：按宝宝写入后原样读回，互不串", () => {
  useStorage();
  const chat = {
    messages: [
      { id: "1", from: "parent" as const, text: "上次喂奶几点" },
      message("2", { cards: [{ kind: "feeding", title: "14:20 配方奶 90 ml", entryId: "e1" }], note: "本机直接算的" }),
    ],
    turns: [{ question: "上次喂奶几点", answer: "14:20。" }],
  };
  writeAgentChat("a", chat);
  assert.deepEqual(readAgentChat("a"), chat);
  assert.deepEqual(readAgentChat("b"), { messages: [], turns: [] });
});

test("助手对话：只留最近若干条和最近 6 轮；没确认的修改草稿不落盘", () => {
  const memory = useStorage();
  const messages = Array.from({ length: MAX_CHAT_MESSAGES + 5 }, (_, index) => message(String(index)));
  messages.push(message("draft", { note: "查了喂奶", proposal: { before: "90", after: "120" } as EditProposal }));
  const turns = Array.from({ length: 9 }, (_, index) => ({ question: `q${index}`, answer: "a" }));
  writeAgentChat("a", { messages, turns });
  const saved = readAgentChat("a");
  assert.equal(saved.messages.length, MAX_CHAT_MESSAGES);
  assert.equal(saved.turns.length, 6);
  assert.equal(saved.turns[0]!.question, "q3");
  const draft = saved.messages.at(-1)!;
  assert.equal(draft.text, EXPIRED_PROPOSAL);
  assert.equal(draft.proposal, undefined);
  assert.doesNotMatch([...memory.map.values()].join(""), /"proposal"|"before"/);
});

test("助手对话：坏数据当作没有对话，坏的单条被丢掉", () => {
  const memory = useStorage();
  for (const raw of ["{", "[]", "null", JSON.stringify({ messages: "x" })]) {
    memory.setItem("babytime.agentChat.a", raw);
    assert.deepEqual(readAgentChat("a"), { messages: [], turns: [] });
  }
  memory.setItem("babytime.agentChat.a", JSON.stringify({
    messages: [message("ok"), { id: 1, from: "agent", text: "x" }, message("bad", { cards: [{ kind: 1 }] as never })],
    turns: [{ question: "q" }],
  }));
  assert.deepEqual(readAgentChat("a"), { messages: [message("ok")], turns: [] });
});

test("助手对话：清空一个宝宝或全部，不碰别的本机设置；没有 localStorage 也不报错", () => {
  const memory = useStorage();
  memory.setItem("babytime.theme", "dark");
  writeAgentChat("a", { messages: [message("1")], turns: [] });
  writeAgentChat("b", { messages: [message("1")], turns: [] });
  clearAgentChats("a");
  assert.equal(readAgentChat("a").messages.length, 0);
  assert.equal(readAgentChat("b").messages.length, 1);
  writeAgentChat("b", { messages: [], turns: [] });
  assert.equal(memory.getItem("babytime.agentChat.b"), null);
  writeAgentChat("a", { messages: [message("1")], turns: [] });
  clearAgentChats();
  assert.deepEqual([...memory.map.keys()], ["babytime.theme"]);
  Reflect.deleteProperty(globalThis, "localStorage");
  writeAgentChat("a", { messages: [message("1")], turns: [] });
  assert.deepEqual(readAgentChat("a"), { messages: [], turns: [] });
});
