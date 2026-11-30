import { createHash, randomUUID } from "node:crypto";
import {
  AGENT_GAVE_UP,
  classifyHomeInput,
  parseAgentReply,
  runAgent,
  type ChatMessage,
} from "../../src/domain/agent.ts";
import { answerLocally } from "../../src/domain/agent-local.ts";
import { guardMedicalOutput, MEDICAL_REPLY } from "../../src/domain/ai.ts";
import { describeCare } from "../../src/domain/care-records.ts";
import { localDate } from "../../src/domain/date.ts";
import { ageOn } from "../../src/domain/age.ts";
import type { BabyProfile, GrowthEntry } from "../../src/types.ts";
import { formatMemoriesForPrompt, parseExplicitMemoryCommand, saveMemoryEntry } from "./memory.ts";
import type { BotStore } from "./store.ts";
import {
  BotWriteConflict,
  MAX_CREATE_BATCH,
  planCreateAction,
  saveBotAction,
  type BotActionPlan,
  type BotWriteContext,
} from "./actions.ts";
import {
  BOT_TOOLS,
  createCareRecordEntry,
  executeBotTool,
  type BotRef,
} from "./tools.ts";
import type {
  BotAction,
  BotCard,
  BotChatFn,
  BotDataSnapshot,
  BotMemorySummary,
  BotMessage,
  BotTurnResult,
} from "./types.ts";

const WEEKDAYS = "日一二三四五六";
const TURN_TIMEOUT_MS = 40_000;
const MAX_BOT_ROUNDS = 5;
const MAX_HISTORY_MESSAGES = 20;
const RECORD_WRITES = new Set(["create_care_record", "update_care_record", "delete_care_record"]);

const MEDICAL_ADVICE_RE =
  /(?:怎么办|吃多少|用多少|几毫升|几ml|正常吗|要不要紧|严重吗|需要去医院|要就医吗|去医院吗|是什么病|是不是.*(?:病|发炎|感染|感冒|肺炎|积食|过敏)|推荐.*药|该不该(?:吃|用|打)|能不能(?:吃|用)|可以吃吗|要吃药吗|发育落后|达标吗|偏高吗|偏低吗)/;

export function isMedicalAdviceQuestion(text: string): boolean {
  return MEDICAL_ADVICE_RE.test(text.trim());
}

export function resolveBotProfile(
  data: BotDataSnapshot,
  babyId?: string,
): { babyId: string; profile?: BabyProfile; entries: GrowthEntry[]; includeUnscoped: boolean } {
  const defaultId = data.profiles[0]?.id;
  const profile = babyId
    ? data.profiles.find((p) => p.id === babyId)
    : data.profiles[0];
  const targetId = babyId || defaultId || "default";
  const includeUnscoped = !babyId || targetId === defaultId;
  const entries = data.entries.filter(
    (entry) => entry.babyId === targetId || (includeUnscoped && !entry.babyId),
  );
  return { babyId: targetId, profile, entries, includeUnscoped };
}

function buildBotSystemPrompt(options: {
  now: Date;
  profile?: BabyProfile;
  memoryBlock: string;
}): string {
  const { now, profile, memoryBlock } = options;
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const age = profile?.birthDate ? ageOn(profile.birthDate, localDate(now)) : null;
  const babyLine = [
    profile?.name ? `宝宝昵称：${profile.name}` : "",
    age?.valid ? `月龄：约 ${age.months} 个月` : "",
  ]
    .filter(Boolean)
    .join("，");

  return [
    "你是 BabyTime 的家庭专属照护助手（Personal Agent）。你可以查询和记录宝宝的照护数据、查看疫苗与儿保日程、查看生长百分位并维护长期记忆。",
    `现在是 ${stamp}，星期${WEEKDAYS[now.getDay()]}。${babyLine ? babyLine + "。" : ""}`,
    memoryBlock ? `以下是已记住的家庭与宝宝长期习惯：\n${memoryBlock}` : "",
    "规则：",
    "1. 所有具体时间、次数与数值必须来自工具结果，先查后答；查不到就直说「记录里还看不出来」。",
    "2. 严禁医疗诊断、病因推测、病情轻重判断、用药剂量推荐或疫苗接种决策建议。遇到此类问题只回复「这类问题请咨询医生或接种门诊」。",
    "3. 记账或修改前对照长期习惯：例如家长说「喝了一顿奶」且长期记忆里有常规奶量或品牌偏好时，可参考但如不确定应保留在备注或请确认。",
    "4. 逐条提出本轮明确要求新增的记录。工具只准备写入；需要确认的记录与同批其他记录会一起交给家长确认。",
    "5. 家长表达稳定的长期习惯、忌口/过敏或家庭分工时，主动调用 save_memory 记住。",
    "6. 回答引用到具体记录时，先单独成行写 `[r1]`（不附带其他字）；引用统计合计时，写 `[stat] 名称 | 数值`。卡片最多 6 行，后面写 1-3 句完整文字。",
  ]
    .filter(Boolean)
    .join("\n");
}

function cardFromEntry(entry: GrowthEntry, summary?: string): BotCard {
  const time = entry.capturedAt.slice(11, 16);
  const label = summary ?? (entry.care ? describeCare(entry.care).replace(/^已记录/, "") : entry.title);
  return {
    kind: entry.care?.kind ?? "note",
    title: `${time} ${label}`.trim(),
    entryId: entry.id,
  };
}

function pendingTextForAction(action: BotAction): string {
  if (action.actionKind === "create") return `这条需要你确认一下再保存：${action.summary}`;
  if (action.actionKind === "update") return "要这样修改吗？确认后才会保存。";
  return `确认要删除这条记录吗？${action.beforeSummary ?? ""}`;
}

type BotReply = Pick<BotMessage, "content"> & Partial<Pick<BotMessage, "cards" | "meta">>;

function formatHistoryMessage(message: BotMessage): ChatMessage {
  if (message.role === "user" || !message.action) {
    return { role: message.role, content: message.content };
  }
  const statusLabel: Record<BotAction["status"], string> = {
    pending: "待家长确认",
    applied: "已保存",
    cancelled: "已取消",
    undone: "已撤销",
  };
  return {
    role: message.role,
    content: `${message.content}\n[操作状态：${statusLabel[message.action.status]} · ${message.action.summary}]`,
  };
}

export function botRequestHash(babyId: string, text: string): string {
  return createHash("sha256").update(JSON.stringify([babyId, text.trim()])).digest("hex");
}

export function readBotTurn(botStore: BotStore, requestId: string, requestHash: string): BotTurnResult | undefined {
  const turn = botStore.getTurn(requestId);
  if (turn && turn.hash !== requestHash) throw new BotWriteConflict("请求标识已用于另一条消息。");
  return turn?.result;
}

export async function handleBotChat(
  input: { babyId?: string; text: string; requestId?: string; now?: Date },
  deps: BotWriteContext & { chat?: BotChatFn; signal?: AbortSignal },
): Promise<BotTurnResult> {
  const now = input.now ?? new Date();
  const cleanText = input.text.trim().slice(0, 400).replace(/[\r\n]+/g, " ");
  const data = deps.loadData();
  const { babyId, profile, entries, includeUnscoped } = resolveBotProfile(data, input.babyId);
  const { botStore } = deps;
  const requestId = input.requestId;
  const requestHash = requestId ? botRequestHash(babyId, input.text) : "";
  const replay = () => requestId ? readBotTurn(botStore, requestId, requestHash) : undefined;
  const previous = replay();
  if (previous) return previous;

  const assistantId = randomUUID();
  const plans: BotActionPlan[] = [];
  const memoryWrites: Array<(sourceMsgId: string) => void> = [];
  const localMeta = { local: true, usedAi: false };
  const finish = (reply: (action: BotAction | undefined, userMessage: BotMessage) => BotReply): BotTurnResult =>
    botStore.transaction(() => {
      const existing = replay();
      if (existing) return existing;
      const userMessage = botStore.addMessage({ babyId, role: "user", content: cleanText, source: "chat", read: true });
      const { action, syncNow } = saveBotAction(plans, { ...deps, messageId: assistantId, babyId, now });
      for (const write of memoryWrites) write(userMessage.id);
      const assistantMessage = botStore.addMessage({
        id: assistantId,
        babyId,
        role: "assistant",
        ...reply(action, userMessage),
        actionId: action?.id ?? null,
        source: "chat",
        read: true,
      });
      if (action) assistantMessage.action = action;
      const turn = { userMessage, assistantMessage, syncNow };
      if (requestId) botStore.rememberTurn(requestId, requestHash, turn);
      return turn;
    });

  if (isMedicalAdviceQuestion(cleanText)) {
    return finish(() => ({ content: MEDICAL_REPLY, meta: localMeta }));
  }

  const explicitMem = parseExplicitMemoryCommand(cleanText);
  if (explicitMem) {
    return finish((_, userMessage) => {
      const saved = saveMemoryEntry(botStore, {
        ...explicitMem,
        babyId,
        sourceMsgId: userMessage.id,
      });
      if (!saved.ok) return { content: saved.error, meta: localMeta };
      const { id, scope, category, content } = saved.memory;
      return {
        content: "好的，已记住：" + content,
        cards: [{ kind: "memory", title: content }],
        meta: { ...localMeta, savedMemories: saved.deduplicated ? [] : [{ id, scope, category, content }] },
      };
    });
  }

  const localAnswer = answerLocally(cleanText, entries, now);
  if (localAnswer) {
    const cards = localAnswer.cards.map((card) =>
      "entry" in card ? cardFromEntry(card.entry, card.summary) : { kind: card.kind, title: card.title, detail: card.detail },
    );
    return finish(() => ({ content: localAnswer.text, cards, meta: localMeta }));
  }

  if (!deps.chat) {
    const intent = classifyHomeInput(cleanText, now);
    if (intent.kind === "record") {
      if (intent.drafts.length > MAX_CREATE_BATCH) {
        return finish(() => ({ content: "一次最多记录 12 条，请分批发送。", meta: localMeta }));
      }
      const batch: BotActionPlan[] = [];
      for (const draft of intent.drafts) {
        const built = createCareRecordEntry({
          babyId,
          kind: draft.kind,
          at: draft.capturedAt || undefined,
          needsTimeConfirmation: draft.needsTimeConfirmation,
          title: draft.title,
          note: draft.note,
          sourceText: draft.sourceText,
          fields: draft as unknown as Record<string, unknown>,
          now,
        });
        if (!built.ok) return finish(() => ({ content: "整批尚未保存：" + built.error, meta: localMeta }));
        batch.push(planCreateAction(built.entry, built.requireConfirm));
      }
      plans.push(...batch);
      return finish((action) => ({ ...writeReply(action!, batch), meta: localMeta }));
    }
    return finish(() => ({
      content: "当前用规则记账、保存记忆和回答固定问题。要自由查档或修改历史记录，请在「我的 → AI 辅助整理」配置并启用模型。",
      meta: localMeta,
    }));
  }

  const chat = deps.chat;
  const deadline = AbortSignal.timeout(TURN_TIMEOUT_MS);
  const signal = deps.signal ? AbortSignal.any([deadline, deps.signal]) : deadline;
  const refs = new Map<string, BotRef>();
  const savedMemories: BotMemorySummary[] = [];
  const seenToolData: string[] = [];
  type TurnWritePhase =
    | { kind: "clean" }
    | { kind: "failed"; error: string; partialPlansCount: number };
  const writeTracker: { phase: TurnWritePhase } = { phase: { kind: "clean" } };
  let modelFinished = false;

  const memoryBlock = formatMemoriesForPrompt(botStore.listMemories(babyId));
  const history = botStore.listMessages(babyId, MAX_HISTORY_MESSAGES)
    .filter((message) => message.source === "chat" || message.source === "proactive")
    .slice(-12)
    .map(formatHistoryMessage);
  const messages: ChatMessage[] = [
    { role: "system", content: buildBotSystemPrompt({ now, profile, memoryBlock }) },
    ...history,
    { role: "user", content: cleanText },
  ];
  const { text: raw, looked } = await runAgent({
    chat: async (messages, tools) => {
      const reply = await chat(messages, tools, signal);
      const writes = reply.toolCalls.filter((call) => RECORD_WRITES.has(call.function.name));
      if (writes.length > 1 && writes.some((call) => call.function.name !== "create_care_record")) {
        writeTracker.phase = {
          kind: "failed",
          error: "修改或删除历史记录时，请每次单独发送一项操作。",
          partialPlansCount: plans.length,
        };
        return { content: "", toolCalls: [] };
      }
      modelFinished = reply.toolCalls.length === 0;
      return reply;
    },
    tools: BOT_TOOLS,
    maxRounds: MAX_BOT_ROUNDS,
    messages,
    execute: (name, args) => {
      const plansBefore = plans.length;
      const outcome = executeBotTool(name, args, {
        babyId,
        profile,
        entries,
        vaccinations: data.vaccinations.filter(
          (item) => item.babyId === babyId || (includeUnscoped && !item.babyId),
        ),
        now,
        refs,
        plans,
        savedMemories,
        memoryWrites,
        botStore,
      });
      if (RECORD_WRITES.has(name)) {
        if (outcome.failed) {
          if (writeTracker.phase.kind === "clean") {
            writeTracker.phase = {
              kind: "failed",
              error: (JSON.parse(outcome.result) as { error: string }).error,
              partialPlansCount: plans.length,
            };
          }
        } else if (
          writeTracker.phase.kind === "failed" &&
          writeTracker.phase.partialPlansCount === 0 &&
          plans.length > plansBefore
        ) {
          writeTracker.phase = { kind: "clean" };
        }
      }
      if (outcome.final) modelFinished = true;
      seenToolData.push(outcome.result);
      return outcome;
    },
  });
  signal.throwIfAborted();

  if (writeTracker.phase.kind === "failed" || (!modelFinished && (plans.length || memoryWrites.length))) {
    const failureReason =
      writeTracker.phase.kind === "failed" ? writeTracker.phase.error : "助手未完成整理，请重试。";
    plans.length = 0;
    memoryWrites.length = 0;
    return finish(() => ({
      content: "整批尚未保存：" + failureReason,
      meta: { local: false, usedAi: true },
    }));
  }

  return finish((action) => {
    const parsedRead = raw.trim() ? readReply(raw, refs, seenToolData) : undefined;
    const reply = action ? mergeWriteAndReadReply(action, plans, parsedRead) : readReply(raw, refs, seenToolData);
    const cards = [
      ...(reply.cards ?? []),
      ...savedMemories.map(({ content }) => ({ kind: "memory" as const, title: "已记住：" + content })),
    ];
    return {
      content: reply.content || (savedMemories.length ? "已记住：" + savedMemories.map((item) => item.content).join("；") : AGENT_GAVE_UP),
      cards,
      meta: { looked, local: false, usedAi: true, ...(savedMemories.length ? { savedMemories } : {}) },
    };
  });
}

function mergeWriteAndReadReply(
  action: BotAction,
  plans: BotActionPlan[],
  parsedRead?: BotReply,
): BotReply {
  const base = writeReply(action, plans);
  if (!parsedRead) return base;
  const extraStats = (parsedRead.cards ?? []).filter((card) => card.kind === "stat");
  const hasSubstantiveQueryAnswer =
    extraStats.length > 0 || (parsedRead.content.length > 16 && !/^已记[下录]/.test(parsedRead.content));
  if (!hasSubstantiveQueryAnswer) return base;
  const combinedContent = parsedRead.content
    ? `${base.content}\n${parsedRead.content}`
    : base.content;
  return {
    content: combinedContent.slice(0, 600),
    cards: [...(base.cards ?? []), ...extraStats],
  };
}

function writeReply(action: BotAction, plans: BotActionPlan[]): BotReply {
  if (action.status === "pending") {
    return { content: plans.length > 1 ? "这批需要你确认一下再保存：" + action.summary : pendingTextForAction(action) };
  }
  const cards = plans.flatMap(({ after }) => after.flatMap((row) => row.kind === "entry" ? [cardFromEntry(row.payload)] : []));
  return { content: cards.length > 1 ? "已记下 " + cards.length + " 条" : "已记下", cards };
}

function readReply(raw: string, refs: Map<string, BotRef>, toolResults: string[]): BotReply {
  const parsed = parseAgentReply(raw);
  const knownNumbers = new Set((toolResults.join("\n").match(/\d+(?:\.\d+)?/g) ?? []).map(Number));
  const cards: BotCard[] = [];
  for (const block of parsed.blocks) {
    if ("ref" in block) {
      const found = refs.get(block.ref);
      if (found && !cards.some((card) => card.entryId === found.entry.id)) {
        cards.push(cardFromEntry(found.entry, found.summary));
      }
    } else {
      const text = [block.title, block.detail].filter(Boolean).join(" ");
      const numbers = (text.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
      if (numbers.every((number) => knownNumbers.has(number)) && !guardMedicalOutput(text).guarded) {
        cards.push({ kind: "stat", title: block.title, detail: block.detail });
      }
    }
  }
  return {
    content: guardMedicalOutput(parsed.text).text.slice(0, 600) ||
      cards.map((card) => [card.title, card.detail].filter(Boolean).join(" ")).join("；"),
    cards,
  };
}
