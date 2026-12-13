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
import { writeDecision } from "../../src/domain/care-intent.ts";
import { buildCareReport, careReportText, parseCareReportRequest } from "../../src/domain/care-report.ts";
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

const MEDICAL_DECISION_RE =
  /是什么病|(?:是不是|会不会是)(?:得了|患了)?(?:生病|发炎|感染|感冒|流感|肺炎|积食|过敏)|(?:要不要|该不该|应不应该|是否需要|需不需要|能不能|可不可以)(?:去医院|就医|看医生|吃药|用药|打疫苗|接种)|(?:要|该|应该|需要|可以)(?:去医院|就医|看医生|吃药|用药|打疫苗|接种)吗|推荐.{0,8}(?:退烧药|药物|什么药)/;
const SYMPTOM_RE = /发烧|发热|咳嗽|腹泻|拉肚子|呕吐|过敏|皮疹|体温(?:\s*\d|偏高|偏低|正常)/;
const SYMPTOM_ASSESSMENT_RE = /怎么办|正常吗|要不要紧|严重吗|偏高吗|偏低吗/;
const GROWTH_ASSESSMENT_RE = /(?:身高|体重|头围|发育).*(?:落后吗|达标吗|正常吗|偏高吗|偏低吗)/;
const MEDICINE_RE = /(?:药物|用药|吃药|药水|药量)(?!记录)|(?:这|那)(?:个|种)药|药(?=[该要]?(?:吃|用|喂|服))|美林|泰诺林|布洛芬|对乙酰氨基酚|抗生素/;
const MEDICATION_ADVICE_RE =
  /(?:吃|用|喂|服)(?:多少|几毫升|几\s*ml|几片|几滴)|(?:怎么|如何|能不能|该不该)(?:吃|用|喂|服)|可以(?:吃|用)吗|剂量应该是/i;

export function isMedicalAdviceQuestion(text: string): boolean {
  return text.split(/[。！？!?；;\r\n]+/).some((sentence) =>
    MEDICAL_DECISION_RE.test(sentence) ||
    GROWTH_ASSESSMENT_RE.test(sentence) ||
    (SYMPTOM_RE.test(sentence) && SYMPTOM_ASSESSMENT_RE.test(sentence)) ||
    (MEDICINE_RE.test(sentence) && MEDICATION_ADVICE_RE.test(sentence)),
  );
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
    "你是 BabyTime 的家庭助手。你可以回答日常照护和通用问题，也可以帮家长查询和记录宝宝的照护数据、查看疫苗与儿保日程、查看生长百分位并维护长期记忆。",
    `现在是 ${stamp}，星期${WEEKDAYS[now.getDay()]}。${babyLine ? babyLine + "。" : ""}`,
    memoryBlock ? `以下是已记住的家庭与宝宝长期习惯：\n${memoryBlock}` : "",
    "规则：",
    "1. 日常照护、知识解释、闲聊和写作等通用问题直接回答，以自然语言、示例和必要的数字说明，无须查询家庭档案。涉及本家庭的具体记录、日期、次数和数值时，先用工具查询、再根据结果回答。缺少数据时说明缺了什么，工具标明截断或范围缩小时要说明实际覆盖范围。",
    "2. 可以解释一般健康知识和回顾真实健康记录。已有用药剂量用查询到的记录卡片呈现。严禁医疗诊断、病因推测、病情轻重判断、用药剂量推荐或疫苗接种决策建议；此类问题请引导咨询医生或接种门诊，同时可以回答其中独立的事实查询。",
    "3. 记账或修改前对照长期习惯：例如家长说「喝了一顿奶」且长期记忆里有常规奶量或品牌偏好时，可参考但如不确定应保留在备注或请确认。",
    "4. 只有家长明确要求记录或陈述了实际发生、意在记录的照护事件时才提出新增。历史修改与删除须有明确意图。普通问题、假设和举例均不得触发写入。需要确认的记录与同批其他记录会一起交给家长确认。",
    "5. 家长明确表达本家庭稳定的长期习惯、忌口/过敏或家庭分工时，主动调用 save_memory 记住。",
    "6. 回答引用到具体记录时，先单独成行写 `[r1]`（不附带其他字）；引用记录的统计合计时，写 `[stat] 名称 | 数值`。卡片最多 6 行，随后用文字回答。",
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
  if (turn && (turn.result.userMessage.deletedMs != null || turn.result.assistantMessage.deletedMs != null)) {
    throw new BotWriteConflict("这轮对话已删除，请发起新消息。");
  }
  return turn?.result;
}

export async function handleBotChat(
  input: { babyId?: string; text: string; requestId?: string; now?: Date },
  deps: BotWriteContext & { chat?: BotChatFn; signal?: AbortSignal },
): Promise<BotTurnResult> {
  const now = input.now ?? new Date();
  const cleanText = input.text.trim();
  const data = deps.loadData();
  const { babyId, profile, entries, includeUnscoped } = resolveBotProfile(data, input.babyId);
  if (!profile || (!input.babyId && data.profiles.length !== 1)) {
    throw new BotWriteConflict("请同步并选择有效的宝宝档案。");
  }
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
      if (!deps.loadData().profiles.some(item => item.id === babyId)) {
        throw new BotWriteConflict("宝宝档案已经删除，请重新选择。");
      }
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

  const reportRequest = parseCareReportRequest(cleanText);
  if (reportRequest) {
    const report = buildCareReport(entries, { ...reportRequest, babyName: profile?.name, now });
    return finish(() => ({
      content: careReportText(report),
      cards: report.metrics.map((metric) => ({ kind: "stat", title: metric.label, detail: metric.value })),
      meta: { ...localMeta, report },
    }));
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
        const decision = writeDecision(draft.sourceText, draft.kind, draft.needsTimeConfirmation);
        if (decision === "reject") {
          return finish(() => ({ content: "请只描述已发生的照护事件，这批尚未保存。", meta: localMeta }));
        }
        const built = createCareRecordEntry({
          babyId,
          kind: draft.kind,
          at: draft.capturedAt || undefined,
          needsTimeConfirmation: draft.needsTimeConfirmation,
          timeHint: draft.timeHint,
          title: draft.title,
          note: draft.note,
          sourceText: draft.sourceText,
          fields: draft as unknown as Record<string, unknown>,
          now,
        });
        if (!built.ok) return finish(() => ({ content: "整批尚未保存：" + built.error, meta: localMeta }));
        batch.push(planCreateAction(built.entry, built.requireConfirm || decision === "review"));
      }
      plans.push(...batch);
      return finish((action) => ({ ...writeReply(action!, batch), meta: localMeta }));
    }
    return finish(() => ({
      content: "规则模式支持记账、保存记忆和常用记录查询。要自由提问或查改历史，请在「我的 → AI 辅助整理」配置并启用模型。",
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
        originalText: cleanText,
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
