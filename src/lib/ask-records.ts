import type { GrowthEntry } from "../types";
import {
  AGENT_GAVE_UP,
  parseAgentReply,
  runAgent,
  type AgentCard,
  type ChatMessage,
} from "../domain/agent.ts";
import { answerLocally } from "../domain/agent-local.ts";
import { EDIT_TOOL, proposeEdit, type EditProposal } from "../domain/agent-edit.ts";
import { AGENT_TOOLS, executeAgentTool, type AgentRef } from "../domain/agent-tools.ts";
import {
  MEDICAL_REPLY,
  QA_SYSTEM_PROMPT,
  buildAgentSystemPrompt,
  buildQAUserPrompt,
  buildStatsDigest,
  guardMedicalOutput,
  isMedicalQuestion,
  maskBabyName,
} from "../domain/ai.ts";
import { describeCare } from "../domain/care-records.ts";
import { deriveSleepSegments } from "../domain/sleep.ts";
import { aggregateByDay, nightSummary } from "../domain/stats.ts";
import { AIServiceError, aiChat, aiChatMessages } from "./ai-service.ts";

export interface AskTurn {
  question: string;
  answer: string;
}
export interface AskResult {
  text: string;
  /** 模型点名展示的记录与合计；文字部分本身是完整回答。 */
  cards: Array<AgentCard | AgentRef>;
  usedAi: boolean;
  /** 本机规则直接算出来的回答，没有调用模型。 */
  local: boolean;
  /** 这次查了哪些记录，给家长看发出去的范围。 */
  looked: string[];
  /** 模型不支持工具调用，退回了只发按天汇总的单轮问答。 */
  degraded: boolean;
  /** 模型提出的修改草稿；家长确认前什么都没改。 */
  proposal?: EditProposal;
}

export const CONFIRM_EDIT = "要这样改吗？确认后才会保存。";

export const MAX_HISTORY_TURNS = 6;

/** 「问问记录」与助手首页共用：医疗问题不调用模型，其余走带只读工具的 agent。 */
export async function askRecords(
  question: string,
  context: {
    entries: GrowthEntry[];
    ageMonths?: number;
    babyName?: string;
    history?: AskTurn[];
    /** 这句话是要改记录：开放 propose_edit，不走本机直答。 */
    edit?: boolean;
  },
  signal?: AbortSignal,
): Promise<AskResult> {
  const text = question.trim().slice(0, 200).replace(/[\r\n]+/g, " ");
  if (isMedicalQuestion(text))
    return { text: MEDICAL_REPLY, cards: [], usedAi: false, local: false, looked: [], degraded: false };
  const now = new Date();
  const mask = (value: string) => maskBabyName(value, context.babyName);
  const local = context.edit ? undefined : answerLocally(mask(text), context.entries, now);
  if (local) return { ...local, usedAi: false, local: true, looked: [], degraded: false };
  const refs = new Map<string, AgentRef>();
  const edits: EditProposal[] = [];
  let seen = "";
  const numbers = (value: string) => (value.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
  const said = (card: AskResult["cards"][number]) =>
    "entry" in card
      ? `${card.entry.capturedAt.slice(5, 16).replace("T", " ")} ${card.summary ?? describeCare(card.entry.care!)}`
      : [card.title, card.detail].filter(Boolean).join(" ");
  const finish = (raw: string, looked: string[], degraded: boolean): AskResult => {
    if (edits[0])
      return { text: CONFIRM_EDIT, cards: [], usedAi: true, local: false, looked, degraded, proposal: edits[0] };
    const reply = parseAgentReply(raw);
    const known = new Set(numbers(seen));
    const cards: AskResult["cards"] = [];
    for (const block of reply.blocks) {
      if ("ref" in block) {
        const found = refs.get(block.ref);
        if (found && !cards.some((card) => "entry" in card && card.entry === found.entry)) cards.push(found);
      } else {
        const card: AgentCard = { kind: "stat", ...block };
        // 合计卡片里的每个数字都要在工具结果里出现过，对不上的整张不显示。
        if (numbers(said(card)).every((value) => known.has(value)) && !guardMedicalOutput(said(card)).guarded)
          cards.push(card);
      }
    }
    const text = guardMedicalOutput(reply.text).text.slice(0, 500);
    // 实测模型会把答案写进 ref 行、文字却说「看不出来」；既然点名了记录，就用本机对这些记录的描述作答。
    const cited = cards.filter((card) => "entry" in card);
    const contradicts = cited.length > 0 && text.includes(AGENT_GAVE_UP.slice(0, -1));
    return {
      text: (contradicts ? "" : text) || (cited.length ? cited : cards).map(said).join("；") || AGENT_GAVE_UP,
      cards,
      usedAi: true,
      local: false,
      looked,
      degraded,
    };
  };
  const messages: ChatMessage[] = [
    { role: "system", content: buildAgentSystemPrompt(now, context.edit) },
    ...(context.history ?? []).slice(-MAX_HISTORY_TURNS).flatMap((turn): ChatMessage[] => [
      { role: "user", content: mask(turn.question) },
      { role: "assistant", content: mask(turn.answer) },
    ]),
    { role: "user", content: mask(text) },
  ];
  try {
    const { text: raw, looked } = await runAgent({
      chat: (next, tools) => aiChatMessages(next, { tools, signal }),
      tools: context.edit ? [...AGENT_TOOLS, EDIT_TOOL] : AGENT_TOOLS,
      execute: (name, args) => {
        const outcome =
          context.edit && name === EDIT_TOOL.function.name
            ? proposeEdit(args, { refs, edits, now })
            : executeAgentTool(name, args, {
                entries: context.entries, now, ageMonths: context.ageMonths, refs,
              });
        seen += outcome.result;
        return outcome;
      },
      messages,
    });
    return finish(raw, looked, false);
  } catch (error) {
    // 不认识 tools 参数的模型服务回 400 或 422，退回只发聚合的单轮问答；404、非 JSON 等重试也没用，直接报错。
    if (context.edit || !(error instanceof AIServiceError) || (error.status !== 400 && error.status !== 422))
      throw error;
    const digest = buildStatsDigest(aggregateByDay(context.entries, 30), {
      ageMonths: context.ageMonths,
      night: nightSummary(context.entries, deriveSleepSegments(context.entries), now),
    });
    seen = digest;
    const raw = await aiChat(QA_SYSTEM_PROMPT, buildQAUserPrompt(mask(text), digest), signal);
    return finish(raw, ["看了最近 30 天的按天汇总"], true);
  }
}
