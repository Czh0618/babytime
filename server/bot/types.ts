import type { ChatReply, ChatTool, ChatMessage } from "../../src/domain/agent.ts";
import type { CareKind } from "../../src/domain/care-types.ts";
import type { CareReport } from "../../src/domain/care-report.ts";
import type { MessageCategory, MessageOperation, MessageView } from "../../src/domain/message-management.ts";
import type { BabyProfile, GrowthEntry, VaccinationRecord } from "../../src/types.ts";

export const BOT_CHAT_MAX_LENGTH = 2_000;

export type BotRole = "user" | "assistant";
export type BotSource = "chat" | "proactive" | "external";
export type BotActionStatus = "pending" | "applied" | "cancelled" | "undone";
export type BotActionKind = "create" | "update" | "delete";
export type MemoryScope = "baby" | "family";
export type MemoryCategory = "preference" | "allergy_food" | "routine" | "family";
export type ProactiveRuleKind =
  | "daily_digest"
  | "weekly_digest"
  | "monthly_digest"
  | "handoff_summary"
  | "health_reminder"
  | "ongoing_sleep_guard"
  | "feeding_window_hint"
  | "observation_digest";

export interface BotCard {
  kind: CareKind | "stat" | "health" | "memory";
  title: string;
  detail?: string;
  entryId?: string;
}

export interface BotMemorySummary {
  id: string;
  category: MemoryCategory;
  scope: MemoryScope;
  content: string;
}

export interface BotMessageMeta {
  report?: CareReport;
  looked?: string[];
  local?: boolean;
  usedAi?: boolean;
  ruleKind?: ProactiveRuleKind;
  savedMemories?: BotMemorySummary[];
  actionHint?: string;
}

export interface BotAction {
  id: string;
  messageId: string;
  babyId: string;
  status: BotActionStatus;
  actionKind: BotActionKind;
  targetKind: "entry";
  targetId: string;
  beforeJson: string | null;
  afterJson: string | null;
  beforeSummary?: string;
  afterSummary?: string;
  timePrompts?: Array<{ id: string; hint: string }>;
  summary: string;
  createdMs: number;
  resolvedMs: number | null;
}

export interface BotMessage {
  processedMs?: number;
  reportChanged?: boolean;
  id: string;
  babyId: string;
  role: BotRole;
  content: string;
  cards: BotCard[];
  actionId: string | null;
  action?: BotAction;
  source: BotSource;
  meta: BotMessageMeta;
  createdMs: number;
  readMs: number | null;
  archivedMs?: number | null;
  deletedMs?: number | null;
}

export interface BotFeedOptions {
  state?: MessageView;
  category?: MessageCategory;
  before?: string;
  limit?: number;
}

export interface BotFeedPage {
  messages: BotMessage[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface BotMessageManagementResult {
  ok: true;
  ids: string[];
  operation: MessageOperation;
  unread: number;
}

export interface BotMemory {
  id: string;
  scope: MemoryScope;
  babyId: string;
  category: MemoryCategory;
  content: string;
  sourceMsgId: string | null;
  updatedMs: number;
}

export interface BotRuleConfig {
  hour?: number;
  minute?: number;
  thresholdMinutes?: number;
  offsetMinutes?: number;
  delayMinutes?: number;
  quietStart?: string;
  quietEnd?: string;
}

export interface BotRule {
  id: string;
  babyId: string;
  ruleKind: ProactiveRuleKind;
  enabled: boolean;
  config: BotRuleConfig;
  lastFiredKey: string | null;
  updatedMs: number;
}

export type BotChatFn = (messages: ChatMessage[], tools: ChatTool[], signal?: AbortSignal) => Promise<ChatReply>;

export interface BotModelRequest {
  id: string;
  messages: ChatMessage[];
  tools: ChatTool[];
}

export interface BotModelResponse {
  id: string;
  reply: ChatReply | null;
}

export interface BotDataSnapshot {
  profiles: BabyProfile[];
  entries: GrowthEntry[];
  vaccinations: VaccinationRecord[];
}

export interface BotSyncResult {
  now: number;
  applied: number;
  rejected: Array<{ kind: string; id: string }>;
}

export interface BotTurnResult {
  userMessage: BotMessage;
  assistantMessage: BotMessage;
  syncNow: number | null;
}

export type BotChatResponse = BotTurnResult | { modelRequest: BotModelRequest };
