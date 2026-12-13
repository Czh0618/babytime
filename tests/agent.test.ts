import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_GAVE_UP,
  classifyHomeInput,
  parseAgentReply,
  runAgent,
  type ChatReply,
} from "../src/domain/agent.ts";
import {
  AGENT_TOOLS,
  MAX_RESULT_CHARS,
  executeAgentTool,
  type AgentRef,
} from "../src/domain/agent-tools.ts";
import { EDIT_TOOL, proposeEdit, type EditProposal } from "../src/domain/agent-edit.ts";
import { answerLocally } from "../src/domain/agent-local.ts";
import { CONFIRM_EDIT, askRecords } from "../src/lib/ask-records.ts";
import { refreshAIStatus } from "../src/lib/ai-service.ts";
import type { GrowthEntry } from "../src/types.ts";

const now = new Date("2026-11-25T15:30:00");

function entry(id: string, capturedAt: string, care: GrowthEntry["care"]): GrowthEntry {
  return {
    id, capturedAt, care, favorite: false, milestone: false, tag: "喂奶",
    title: "小满的秘密标题", note: "奶奶说的悄悄话",
  };
}

const entries: GrowthEntry[] = [
  entry("a", "2026-11-25T09:00", { kind: "feeding", amountMl: 90, feedingMethod: "bottle-formula", food: "南瓜泥", sourceText: "小满喝了九十" }),
  entry("b", "2026-11-25T14:20", { kind: "diaper", diaper: "wet", sourceText: "换了尿布" }),
  entry("c", "2026-11-24T20:00", { kind: "feeding", amountMl: 120, sourceText: "喝了一百二" }),
  entry("d", "2026-11-25T10:00", { kind: "medicine", medicineName: "美林", dose: "2.5ml", sourceText: "吃了美林" }),
  entry("e", "2026-10-01T10:00", { kind: "feeding", amountMl: 60, sourceText: "很久以前" }),
];
const context = { entries, now, ageMonths: 4 };

const call = (name: string, args: unknown, id = "c1"): ChatReply => ({
  content: "",
  toolCalls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});
const scripted = (replies: ChatReply[]) => {
  const seen: number[] = [];
  return {
    seen,
    chat: async (messages: unknown[]) => {
      seen.push(messages.length);
      return replies[Math.min(seen.length - 1, replies.length - 1)]!;
    },
  };
};
const execute = (name: string, args: Record<string, unknown>) =>
  executeAgentTool(name, args, context);

test("query_records 只返回时间与枚举/数值字段，不带任何自由文本", () => {
  const { result, summary } = execute("query_records", { kind: "feeding" });
  const parsed = JSON.parse(result);
  assert.deepEqual(parsed.records, [
    { at: "2026-11-25T09:00", amountMl: 90, feedingMethod: "bottle-formula" },
    { at: "2026-11-24T20:00", amountMl: 120 },
    { at: "2026-10-01T10:00", amountMl: 60 },
  ]);
  assert.equal(parsed.from, undefined);
  assert.doesNotMatch(result, /小满|悄悄话|南瓜泥|秘密|喝了|"id"/);
  assert.equal(summary, "查了最近 3 条喂奶记录");
  assert.equal(execute("query_records", { kind: "feeding", from: "2026-11-24" }).summary, "查了 11-24 至 11-25 的 2 条喂奶记录");
  assert.equal(execute("query_records", { kind: "feeding", to: "2026-11-24", limit: 1 }).summary, "查了 11-24 及之前最近 1 条喂奶记录");
});

test("query_records：升序、单日、条数上限与截断标记", () => {
  const day = JSON.parse(execute("query_records", { kind: "feeding", from: "2026-11-24", to: "2026-11-24" }).result);
  assert.equal(day.total, 1);
  const asc = JSON.parse(execute("query_records", { kind: "feeding", from: "2026-11-24", order: "asc", limit: 1 }).result);
  assert.equal(asc.records[0].at, "2026-11-24T20:00");
  assert.equal(asc.truncated, true);
  const recent = JSON.parse(execute("query_records", { kind: "feeding", order: "asc", limit: 2 }).result);
  assert.deepEqual(recent.records.map((row: { at: string }) => row.at), ["2026-11-24T20:00", "2026-11-25T09:00"]);
});

test("query_records：体温用药等类型被拒，跨度收到 31 天内，结果不超过 4KB", () => {
  for (const kind of ["medicine", "temperature", "vaccination", "note", undefined]) {
    assert.match(execute("query_records", { kind }).result, /error/);
    assert.equal(execute("query_records", { kind }).failed, true);
  }
  assert.equal(execute("query_records", { kind: "feeding" }).failed, undefined);
  const wide = JSON.parse(execute("query_records", { kind: "feeding", from: "2026-01-01" }).result);
  assert.equal(wide.from, "2026-10-25");
  assert.equal(wide.total, 2);
  const many = Array.from({ length: 200 }, (_, index) =>
    entry(`m${index}`, `2026-11-2${index % 5}T10:${String(index % 60).padStart(2, "0")}`, {
      kind: "feeding", amountMl: 90, feedingMethod: "bottle-breastmilk", breastSide: "both",
      leftMinutes: 10, rightMinutes: 10, feedingMinutes: 20, sourceText: "x",
    }));
  const big = executeAgentTool("query_records", { kind: "feeding", limit: 50 }, { entries: many, now });
  assert.ok(big.result.length <= MAX_RESULT_CHARS);
  assert.equal(JSON.parse(big.result).truncated, true);
});

test("daily_stats 复用按天聚合，未知工具返回错误", () => {
  const stats = JSON.parse(execute("daily_stats", { days: 2 }).result);
  assert.equal(stats.days.length, 2);
  assert.equal(stats.days[1].intakeMl, 90);
  assert.equal(JSON.parse(execute("daily_stats", { days: 999 }).result).days.length, 30);
  assert.match(execute("drop_table", {}).result, /error/);
});

test("runAgent：直接回答时不执行工具", async () => {
  const { chat, seen } = scripted([{ content: "你好", toolCalls: [] }]);
  const result = await runAgent({ chat, tools: AGENT_TOOLS, execute, messages: [{ role: "user", content: "在吗" }] });
  assert.deepEqual(result, { text: "你好", looked: [] });
  assert.deepEqual(seen, [1]);
});

test("runAgent：工具结果回填后再回答，连续两次调用都记入 looked", async () => {
  const { chat, seen } = scripted([
    call("query_records", { kind: "diaper" }),
    call("daily_stats", { days: 3 }, "c2"),
    { content: "14:20，是湿的。", toolCalls: [] },
  ]);
  const result = await runAgent({ chat, tools: AGENT_TOOLS, execute, messages: [{ role: "user", content: "上次换尿布几点" }] });
  assert.equal(result.text, "14:20，是湿的。");
  assert.deepEqual(result.looked, ["查了最近 1 条换尿布记录", "看了最近 3 天的按天汇总"]);
  assert.deepEqual(seen, [1, 3, 5]);
});

test("runAgent：参数不是合法 JSON 时按空参数执行；一直要工具则四轮后收尾", async () => {
  const bad: ChatReply = { content: "", toolCalls: [{ id: "x", type: "function", function: { name: "query_records", arguments: "{oops" } }] };
  const { chat, seen } = scripted([bad]);
  const offered: number[] = [];
  const result = await runAgent({
    chat: (messages, tools) => (offered.push(tools.length), chat(messages)),
    tools: AGENT_TOOLS, execute, messages: [{ role: "user", content: "?" }],
  });
  assert.equal(result.text, AGENT_GAVE_UP);
  assert.equal(seen.length, 4);
  assert.deepEqual(offered, [2, 2, 2, 0]);
  assert.deepEqual(result.looked, []);
});

test("首页输入分流：提问、记录、修改、说不清各走各的", () => {
  const kind = (text: string) => classifyHomeInput(text, now).kind;
  for (const text of [
    "上次喂奶几点", "上次换尿布是什么时候", "今天喝了多少", "这周喂了几次", "最近睡得怎么样",
    "昨晚睡了多久", "今天换尿布了吗", "上周三喝了多少奶？", "最近一次体重是多少", "今天有没有换过尿布",
  ]) assert.equal(kind(text), "ask", text);
  for (const text of [
    "刚喝了90奶粉", "下午三点喝了120毫升奶", "换了尿布", "拉了便便换了尿布", "宝宝睡着了",
    "宝宝醒了", "亲喂左边15分钟", "吸奶120毫升", "体重7.2公斤", "体温38度5",
  ]) assert.equal(kind(text), "record", text);
  for (const text of ["删掉上一条", "撤销刚才的", "把刚才那次删了"]) assert.equal(kind(text), "remove", text);
  for (const text of [
    "把刚才那次奶量改成120", "刚才那次尿布其实是脏的",
    "刚才奶量写错了，是120", "不是90是120", "刚才那顿记错了应该是母乳", "刚才那次再加30",
  ]) assert.equal(kind(text), "edit", text);
  assert.equal(kind("刚才那次喝了多少"), "ask");
  for (const text of ["发烧了要不要紧", "这样正常吗"]) assert.equal(kind(text), "ask", text);
  for (const text of ["今天天气真好", "奶奶来了", "你好", "谢谢"])
    assert.equal(kind(text), "unclear", text);
});

test("首页不将计划、衣服和剩余奶量识别为已发生的照护", () => {
  for (const text of ["换了衣服", "奶瓶里还有 90 毫升", "冲了 120 毫升奶", "待会喂奶，稍后换尿布"])
    assert.equal(classifyHomeInput(text, now).kind, "unclear", text);
  assert.equal(classifyHomeInput("宝宝睡着了吗？", now).kind, "ask");
});

test("parseAgentReply：ref 与 stat 开头的行是卡片，其余是文字，最多 6 张", () => {
  const reply = parseAgentReply([
    "[r2] 11-25 16:07 | 喂奶 90 ml",
    "- [r1]、[r3]",
    "[stat] 今日合计 | 540 ml",
    "[stat] 喂奶 1 次 |",
    "[medicine] 美林 2.5ml",
    "上次喂奶是 14:20，见 [r2]。",
  ].join("\n"));
  assert.deepEqual(reply.blocks, [
    { ref: "r2" }, { ref: "r1" }, { ref: "r3" },
    { title: "今日合计", detail: "540 ml" },
    { title: "喂奶 1 次" },
  ]);
  assert.equal(reply.text, "[medicine] 美林 2.5ml\n上次喂奶是 14:20，见 [r2]。");
  assert.deepEqual(parseAgentReply("只有一句话。"), { text: "只有一句话。", blocks: [] });
  assert.equal(parseAgentReply(Array.from({ length: 9 }, (_, index) => `[r${index}]`).join("\n")).blocks.length, 6);
});

test("query_records：传入 refs 时每条带 ref 并登记到本机记录，跨次调用不重号", () => {
  const refs = new Map<string, AgentRef>();
  const first = JSON.parse(executeAgentTool("query_records", { kind: "feeding" }, { ...context, refs }).result);
  executeAgentTool("query_records", { kind: "diaper" }, { ...context, refs });
  assert.deepEqual(first.records.map((row: { ref: string }) => row.ref), ["r1", "r2", "r3"]);
  assert.deepEqual([...refs].map(([ref, item]) => `${ref}:${item.entry.id}`), ["r1:a", "r2:c", "r3:e", "r4:b"]);
});

test("query_records：不传 from 时两个月前的测量也能查到", () => {
  const old = [entry("w", "2026-09-20T10:00", { kind: "measurement", weightKg: 7.2, sourceText: "称了体重" })];
  const found = JSON.parse(executeAgentTool("query_records", { kind: "measurement", limit: 1 }, { entries: old, now }).result);
  assert.deepEqual(found.records, [{ at: "2026-09-20T10:00", weightKg: 7.2 }]);
  assert.equal(JSON.parse(executeAgentTool("query_records", { kind: "measurement", from: "2026-11-01" }, { entries: old, now }).result).total, 0);
});

test("query_records：睡眠返回配对后的分段，进行中的带已睡分钟数，超过一天没醒的不算", () => {
  const sleeps = [
    entry("s0", "2026-11-20T21:00", { kind: "sleep", sleepState: "asleep", sourceText: "睡了" }),
    entry("s1", "2026-11-24T22:00", { kind: "sleep", sleepState: "asleep", sourceText: "睡了" }),
    entry("s2", "2026-11-25T06:30", { kind: "sleep", sleepState: "awake", sourceText: "醒了" }),
    entry("s3", "2026-11-25T13:00", { kind: "sleep", durationMinutes: 45, sleepKind: "catch-up", sourceText: "补觉" }),
    entry("s4", "2026-11-25T14:55", { kind: "sleep", sleepState: "asleep", sourceText: "睡了" }),
  ];
  const refs = new Map<string, AgentRef>();
  const found = JSON.parse(executeAgentTool("query_records", { kind: "sleep" }, { entries: sleeps, now, refs }).result);
  assert.deepEqual(found.records, [
    { ref: "r1", at: "2026-11-25T14:55", ongoing: true, elapsedMinutes: 35, sleepKind: "nap" },
    { ref: "r2", at: "2026-11-25T13:00", end: "2026-11-25T13:45", minutes: 45, sleepKind: "catch-up" },
    { ref: "r3", at: "2026-11-24T22:00", end: "2026-11-25T06:30", minutes: 510, sleepKind: "night" },
  ]);
  assert.deepEqual([...refs.values()].map((item) => `${item.entry.id}:${item.summary}`), [
    "s4:还在睡 · 已睡 35 分钟", "s3:睡到 13:45 · 45 分钟", "s1:睡到 06:30 · 510 分钟",
  ]);
  const stale = executeAgentTool("query_records", { kind: "sleep" }, { entries: sleeps.slice(0, 1), now });
  assert.equal(JSON.parse(stale.result).total, 0);
});

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}
const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});
function useAI(responses: Array<{ status: number; body: unknown }>) {
  const memory = new MemoryStorage();
  memory.setItem("babytime.aiService", JSON.stringify({
    baseUrl: "https://models.example.com/v1", apiKey: "sk-test", model: "m", enabled: true,
  }));
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: memory });
  refreshAIStatus();
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    const next = responses[bodies.length - 1]!;
    return new Response(JSON.stringify(next.body), { status: next.status });
  }) as typeof fetch;
  return bodies;
}
const reply = (message: unknown) => ({ status: 200, body: { choices: [{ message }] } });

test("askRecords：医疗问题固定回复，不发请求", async () => {
  const bodies = useAI([]);
  const result = await askRecords("发烧了要不要紧", { entries });
  assert.equal(result.usedAi, false);
  assert.equal(bodies.length, 0);
});

test("askRecords：带工具请求，历史只带问答文本，回答过守门", async () => {
  const bodies = useAI([
    reply({ content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "query_records", arguments: '{"kind":"diaper"}' } }] }),
    reply({ content: "14:20 换的。建议马上就医。" }),
  ]);
  const result = await askRecords("昨天下午换尿布是几点", {
    entries, history: [{ question: "今天喝了多少", answer: "90 毫升。" }],
  });
  assert.equal(bodies.length, 2);
  assert.equal((bodies[0]!.tools as unknown[]).length, 2);
  assert.equal((bodies[0]!.messages as unknown[]).length, 4);
  const sent = JSON.stringify(bodies);
  assert.doesNotMatch(sent, /小满|悄悄话|南瓜泥|美林/);
  assert.match(result.text, /14:20/);
  assert.doesNotMatch(result.text, /马上就医/);
  assert.equal(result.looked.length, 1);
  assert.equal(result.degraded, false);
});

test("askRecords：ref 卡片指回本机记录，数字对不上或带医疗判断的合计卡片被丢弃", async () => {
  const toolCall = reply({ content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "query_records", arguments: '{"kind":"feeding"}' } }] });
  useAI([toolCall, reply({ content: "[r1]\n[r9]\n[stat] 最近两次 | 90 ml 和 120 ml\n[stat] 合计 | 210 ml\n[stat] 建议马上就医\n09:00 喝的。" })]);
  const result = await askRecords("前天喂奶几点", { entries });
  assert.deepEqual(result.cards, [
    { entry: entries[0] },
    { kind: "stat", title: "最近两次", detail: "90 ml 和 120 ml" },
  ]);
  assert.equal(result.text, "09:00 喝的。");
  useAI([toolCall, reply({ content: "[r2]" })]);
  assert.equal((await askRecords("昨天喂奶几点", { entries })).text, "11-24 20:00 120 ml");
  useAI([toolCall, reply({ content: "[r2] 喂奶 | 120 ml\n记录里还看不出来。" })]);
  assert.equal((await askRecords("昨天喂奶几点", { entries })).text, "11-24 20:00 120 ml");
  useAI([toolCall, reply({ content: "记录里还看不出来。" })]);
  assert.equal((await askRecords("上个月喂奶几点", { entries })).text, "记录里还看不出来。");
});

test("propose_edit：只出草稿不改记录；没查过的 ref、越界值、白名单外字段、第二条草稿都被拒", () => {
  const before = JSON.stringify(entries);
  const setup = () => {
    const edits: EditProposal[] = [];
    const tools = { ...context, refs: new Map<string, AgentRef>(), edits };
    executeAgentTool("query_records", { kind: "feeding", limit: 1 }, tools);
    executeAgentTool("query_records", { kind: "diaper", limit: 1 }, tools);
    return { edits, propose: (ref: string, fields: unknown) => proposeEdit({ ref, fields }, tools) };
  };
  const { edits, propose } = setup();
  assert.match(propose("r9", { amountMl: 120 }).result, /没有这个 ref/);
  assert.match(propose("r1", { amountMl: 999 }).result, /400 ml 以内/);
  assert.match(propose("r1", { amountMl: "120" }).result, /需要是数字/);
  assert.match(propose("r2", { diaper: "soaked" }).result, /只能是 wet、dirty/);
  assert.match(propose("r1", { at: "2026-11-26T08:00" }).result, /不能晚于现在/);
  assert.match(propose("r1", { note: "改备注", title: "改标题", sourceText: "x", diaper: "dirty" }).result, /没有区别/);
  assert.equal(edits.length, 0);
  const ok = propose("r1", { amountMl: 120, at: "2026-11-25T09:30", note: "夹带的备注" });
  assert.deepEqual(JSON.parse(ok.result), { ok: true });
  assert.equal(ok.final, true);
  assert.equal(edits[0]!.before, "11-25 09:00 配方奶 90 ml");
  assert.equal(edits[0]!.after, "11-25 09:30 配方奶 120 ml");
  assert.equal(edits[0]!.draft.note, "奶奶说的悄悄话");
  assert.equal(edits[0]!.previous.care!.amountMl, 90);
  assert.match(propose("r2", { diaper: "dirty" }).result, /一次只能提一条/);
  assert.equal(JSON.stringify(entries), before);
  assert.equal(setup().propose("r2", { diaper: "dirty" }).final, true);
  assert.match(executeAgentTool("propose_edit", { ref: "r1", fields: { amountMl: 120 } }, { ...context, refs: new Map() }).result, /没有这个工具/);
});

test("propose_edit：睡眠改时长时连同状态一起改，改回睡着时清掉时长", () => {
  const sleeps = [
    entry("s1", "2026-11-25T13:00", { kind: "sleep", sleepState: "asleep", sourceText: "睡了" }),
    entry("s2", "2026-11-25T13:50", { kind: "sleep", sleepState: "awake", sourceText: "醒了" }),
  ];
  const run = (list: GrowthEntry[], fields: unknown) => {
    const edits: EditProposal[] = [];
    const tools = { entries: list, now, refs: new Map<string, AgentRef>(), edits };
    executeAgentTool("query_records", { kind: "sleep", limit: 1 }, tools);
    proposeEdit({ ref: "r1", fields }, tools);
    return edits[0]!;
  };
  const longer = run(sleeps, { durationMinutes: 60 });
  assert.equal(longer.entry.id, "s1");
  assert.deepEqual(
    [longer.draft.care!.sleepState, longer.draft.care!.durationMinutes, longer.after],
    ["duration", 60, "11-25 13:00 60 分钟"],
  );
  const fixed = [entry("s3", "2026-11-25T13:00", { kind: "sleep", sleepState: "duration", durationMinutes: 45, sourceText: "补记" })];
  const back = run(fixed, { sleepState: "asleep" });
  assert.equal(back.draft.care!.durationMinutes, undefined);
  assert.equal(back.after, "11-25 13:00 睡着了");
});

test("askRecords：修改模式多给 propose_edit，提出草稿后不再问模型，回答固定为确认提示", async () => {
  const bodies = useAI([
    reply({ content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "query_records", arguments: '{"kind":"feeding","limit":1}' } }] }),
    reply({ content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "propose_edit", arguments: '{"ref":"r1","fields":{"amountMl":120}}' } }] }),
    reply({ content: "已经帮你改好了。" }),
  ]);
  const result = await askRecords("把刚才那次奶量改成120", { entries, edit: true });
  assert.equal(bodies.length, 2);
  assert.deepEqual((bodies[0]!.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name), ["query_records", "daily_stats", EDIT_TOOL.function.name]);
  assert.match(JSON.stringify(bodies[0]!.messages), /propose_edit/);
  assert.equal(result.text, CONFIRM_EDIT);
  assert.equal(result.proposal!.after, "11-25 09:00 配方奶 120 ml");
  assert.equal(entries[0]!.care!.amountMl, 90);
  const plain = useAI([reply({ content: "记录里还看不出来。" })]);
  assert.equal((await askRecords("这周喂了几次", { entries })).proposal, undefined);
  assert.equal((plain[0]!.tools as unknown[]).length, 2);
  assert.doesNotMatch(JSON.stringify(plain[0]!.messages), /propose_edit/);
});

test("answerLocally：固定问法本机直答，带别的条件的不接", () => {
  const sleeping = [...entries, entry("s", "2026-11-25T14:55", { kind: "sleep", sleepState: "asleep", sourceText: "睡了" })];
  const answer = (question: string, list = entries) => answerLocally(question, list, now);
  assert.deepEqual(answer("上次喂奶几点？"), {
    text: "上次喂奶是 09:00（配方奶 90 ml），距现在 6 小时 30 分。", cards: [{ entry: entries[0] }],
  });
  assert.equal(answer("宝宝上次换尿布是什么时候")!.text, "上次换尿布是 14:20（尿湿），距现在 1 小时 10 分。");
  assert.deepEqual(answer("这一觉睡了多久", sleeping), {
    text: "这一觉从 14:55 开始，已经睡了 35 分钟。",
    cards: [{ entry: sleeping.at(-1), summary: "还在睡 · 已睡 35 分钟" }],
  });
  assert.equal(answer("睡了多久了")!.text, "还没有睡眠记录。");
  assert.deepEqual(answer("今天喝了多少"), {
    text: "今天记了 1 次喂奶，写了奶量的合计 90 ml。", cards: [{ kind: "stat", title: "今日奶量", detail: "90 ml" }],
  });
  assert.equal(answer("今天喂了几次")!.text, "今天记了 1 次喂奶。");
  assert.equal(answer("今天换了几次尿布")!.text, "今天记了 1 次换尿布。");
  assert.equal(answer("上次喂奶几点", [])!.text, "还没有喂奶记录。");
  assert.equal(answer("今天喝了多少", [])!.text, "今天还没有喂奶记录。");
  for (const question of ["昨晚睡了多久", "昨天喝了多少", "上次喂奶喝了多少", "这周喂了几次", "今天换了几次尿布，分别几点", "最近一次体重"])
    assert.equal(answer(question), undefined, question);
});

test("askRecords：固定问法不发请求，没配 AI 也能答", async () => {
  const bodies = useAI([]);
  const result = await askRecords("小满上次喂奶几点", { entries, babyName: "小满" });
  assert.equal(bodies.length, 0);
  assert.equal(result.local, true);
  assert.equal(result.usedAi, false);
  assert.equal(result.cards.length, 1);
  assert.match(result.text, /^上次喂奶是 /);
});

test("askRecords：提问与历史里的宝宝姓名发出前替换成「宝宝」", async () => {
  const bodies = useAI([reply({ content: "90 毫升。" })]);
  await askRecords("小满这周喝了多少", {
    entries, babyName: "小满", history: [{ question: "小满昨天呢", answer: "小满昨天喝了 120 毫升。" }],
  });
  const sent = JSON.stringify(bodies);
  assert.doesNotMatch(sent, /小满/);
  assert.match(sent, /宝宝这周喝了多少/);
});

test("askRecords：404 不降级，直接报错；422 与 400 一样降级", async () => {
  const notFound = useAI([{ status: 404, body: {} }, reply({ content: "不该走到这里" })]);
  await assert.rejects(askRecords("这周喂了几次", { entries }), /404/);
  assert.equal(notFound.length, 1);
  useAI([{ status: 422, body: {} }, reply({ content: "今天喂了 1 次。" })]);
  assert.equal((await askRecords("这周喂了几次", { entries })).degraded, true);
});

test("askRecords：模型服务不认 tools（400）时退回只发聚合的单轮问答", async () => {
  const bodies = useAI([{ status: 400, body: {} }, reply({ content: "今天喂了 1 次。" })]);
  const result = await askRecords("这周喂了几次", { entries });
  assert.equal(result.degraded, true);
  assert.equal(result.text, "今天喂了 1 次。");
  assert.equal(bodies[1]!.tools, undefined);
});
