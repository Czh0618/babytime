import type { CareKind, VoiceDraft } from "./care-types.ts";
import { parseVoiceTranscript } from "./voice-parser.ts";
import { careIntent } from "./care-intent.ts";

export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}
export interface ChatTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
export interface ChatReply {
  content: string;
  toolCalls: ChatToolCall[];
}
export interface ToolOutcome {
  result: string;
  /** 给家长看的一句话：这次查了什么。 */
  summary: string;
  /** 这一步已经得到要交给界面的结果，不必再问模型。 */
  final?: boolean;
  /** 参数不对或查不了：result 里是给模型看的错误说明。 */
  failed?: boolean;
}

export const AGENT_MAX_ROUNDS = 4;
export const AGENT_GAVE_UP = "记录里还看不出来。";

/** 模型要工具就执行并回填，直到给出文字；超过轮数以固定话术收尾。 */
export async function runAgent(options: {
  chat: (messages: ChatMessage[], tools: ChatTool[]) => Promise<ChatReply>;
  tools: ChatTool[];
  execute: (name: string, args: Record<string, unknown>) => ToolOutcome;
  messages: ChatMessage[];
  maxRounds?: number;
}): Promise<{ text: string; looked: string[] }> {
  const messages = [...options.messages];
  const looked = new Set<string>();
  const rounds = options.maxRounds ?? AGENT_MAX_ROUNDS;
  for (let round = 0; round < rounds; round++) {
    // 最后一轮不再给工具，让模型用已经查到的结果直接回答。
    const reply = await options.chat(messages, round === rounds - 1 ? [] : options.tools);
    if (!reply.toolCalls.length) return { text: reply.content, looked: [...looked] };
    messages.push({ role: "assistant", content: reply.content, tool_calls: reply.toolCalls });
    let finishedEarly = false;
    for (const call of reply.toolCalls) {
      let args: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(call.function.arguments || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
          args = parsed as Record<string, unknown>;
      } catch {
        args = {};
      }
      const outcome = options.execute(call.function.name, args);
      if (outcome.summary) looked.add(outcome.summary);
      if (outcome.final) finishedEarly = true;
      messages.push({ role: "tool", tool_call_id: call.id, content: outcome.result });
    }
    if (finishedEarly) return { text: "", looked: [...looked] };
  }
  return { text: AGENT_GAVE_UP, looked: [...looked] };
}

export interface AgentCard {
  kind: CareKind | "stat";
  title: string;
  detail?: string;
}
/** 模型只指出展示哪条记录（ref），记录卡片的内容由本机按真实记录渲染，数字不经模型转述。 */
export type ReplyBlock = { ref: string } | { title: string; detail?: string };

export const MAX_CARDS = 6;
const REF_LINE = /^\s*(?:[-*•]\s*)?\[r\d+\]/;
const STAT_LINE = /^\s*(?:[-*•]\s*)?\[stat\]\s*([^|｜]+?)\s*(?:[|｜]\s*(.*?)\s*)?$/;

/** 以 [r1] 或 [stat] 开头的行是卡片，其余行是文字；ref 行里模型顺手复述的内容不采用。 */
export function parseAgentReply(raw: string): { text: string; blocks: ReplyBlock[] } {
  const blocks: ReplyBlock[] = [];
  const rest: string[] = [];
  for (const line of raw.split("\n")) {
    const stat = STAT_LINE.exec(line);
    if (REF_LINE.test(line))
      blocks.push(...line.match(/\[r\d+\]/g)!.map((ref) => ({ ref: ref.slice(1, -1) })));
    else if (stat)
      blocks.push({ title: stat[1]!.slice(0, 40), ...(stat[2] ? { detail: stat[2].slice(0, 40) } : {}) });
    else rest.push(line);
  }
  return { text: rest.join("\n").trim(), blocks: blocks.slice(0, MAX_CARDS) };
}

const REMOVE = /删掉|删除|删了|撤销/;
const EDIT = /改成|改为|改一下|改到|写错|记错|其实是|应该是|不是.+是/;
const ABOUT_LAST = /刚才那[次条顿]/;

export type HomeIntent =
  | { kind: "ask" }
  | { kind: "edit" }
  | { kind: "remove" }
  | { kind: "record"; drafts: VoiceDraft[] }
  | { kind: "unclear"; drafts: VoiceDraft[] };

/**
 * 首页输入分流，只用本机规则，不为分流调用模型。纠错口语先于一切判断，绝不当成新记录直存。
 * shortcut: 关键词级判断会漏判，漏掉的落到 unclear 由家长二选一；误判率高了再换成模型分类。
 */
export function classifyHomeInput(text: string, now = new Date()): HomeIntent {
  const source = text.trim();
  if (REMOVE.test(source)) return { kind: "remove" };
  if (EDIT.test(source)) return { kind: "edit" };
  const intent = careIntent(source);
  if (intent === "question") return { kind: "ask" };
  if (ABOUT_LAST.test(source)) return { kind: "edit" };
  const drafts = parseVoiceTranscript(source, now);
  return intent === "event" && drafts.some((draft) => draft.kind !== "note")
    ? { kind: "record", drafts }
    : { kind: "unclear", drafts };
}
