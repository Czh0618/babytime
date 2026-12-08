import type {
  BotAction,
  BotChatResponse,
  BotFeedOptions,
  BotFeedPage,
  BotMemory,
  BotMessage,
  BotMessageManagementResult,
  BotModelResponse,
  BotRule,
  BotRuleConfig,
  BotTurnResult,
  MemoryCategory,
  MemoryScope,
  ProactiveRuleKind,
} from "../../server/bot/types";
import { createId } from "../domain/id.ts";
import type { MessageOperation } from "../domain/message-management.ts";
import { AIServiceError, aiChatMessages, readAIConfig } from "./ai-service.ts";
import { SyncApiError, syncApiRequest } from "./sync-service.ts";

const CHAT_TIMEOUT_MS = 50_000;
const PENDING_CHAT_TTL_MS = 5 * 60_000;

interface PendingChatEntry {
  requestId: string;
  ts: number;
  modelReplySent?: boolean;
}

const pendingChats = new Map<string, PendingChatEntry>();

function readStoredPending(storageKey: string, now: number): PendingChatEntry | undefined {
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as PendingChatEntry).requestId === "string" &&
      typeof (parsed as PendingChatEntry).ts === "number"
    ) {
      const entry = parsed as PendingChatEntry;
      if (now - entry.ts <= PENDING_CHAT_TTL_MS) return entry;
      window.sessionStorage.removeItem(storageKey);
      return undefined;
    }
  } catch {
    try {
      window.sessionStorage.removeItem(storageKey);
    } catch {}
  }
  return undefined;
}

function storePending(key: string, storageKey: string | undefined, entry: PendingChatEntry): void {
  pendingChats.set(key, entry);
  if (!storageKey) return;
  try {
    window.sessionStorage.setItem(storageKey, JSON.stringify(entry));
  } catch {}
}

function clearPending(key: string, storageKey: string | undefined, requestId: string): void {
  if (pendingChats.get(key)?.requestId === requestId) pendingChats.delete(key);
  if (!storageKey) return;
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<PendingChatEntry>;
    if (parsed.requestId === requestId) window.sessionStorage.removeItem(storageKey);
  } catch {}
}

async function pendingChatKey(input: string): Promise<string | undefined> {
  try {
    if (!window.sessionStorage || !globalThis.crypto?.subtle) return undefined;
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
    const hex = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return "babytime.bot.pending." + hex;
  } catch {
    return undefined;
  }
}

export interface BotStatusResponse {
  ok: boolean;
  clientModelSupported?: boolean;
  unreadByBaby: Record<string, number>;
}

export interface BotFeedResponse extends BotFeedPage {
  babyId: string;
  unread: number;
}

export interface BotRuleDefinition {
  ruleKind: ProactiveRuleKind;
  label: string;
  description: string;
  defaultEnabled: boolean;
  defaultConfig: BotRuleConfig;
}

export interface BotRulesResponse {
  babyId: string;
  rules: BotRule[];
  definitions: BotRuleDefinition[];
}

export function fetchBotStatus(): Promise<BotStatusResponse> {
  return syncApiRequest<BotStatusResponse>("GET", "/sync/bot/status");
}

export function fetchBotFeed(babyId: string, options: number | BotFeedOptions = 60): Promise<BotFeedResponse> {
  const query = typeof options === "number" ? { limit: options } : options;
  const qs = new URLSearchParams({ babyId, limit: String(query.limit ?? 60) });
  if (query.state) qs.set("state", query.state);
  if (query.category) qs.set("category", query.category);
  if (query.before) qs.set("before", query.before);
  return syncApiRequest<BotFeedResponse>("GET", `/sync/bot/feed?${qs.toString()}`);
}

export function markBotFeedRead(babyId: string, ids?: string[]): Promise<{ ok: boolean; readCount: number }> {
  return syncApiRequest("POST", "/sync/bot/feed/read", { babyId, ...(ids ? { ids } : {}) });
}

export function manageBotMessagesApi(
  babyId: string,
  ids: string[],
  operation: MessageOperation,
): Promise<BotMessageManagementResult> {
  return syncApiRequest("POST", "/sync/bot/messages/batch", { babyId, ids, operation });
}

export async function sendBotChat(babyId: string, text: string): Promise<BotTurnResult> {
  const now = Date.now();
  const key = JSON.stringify([babyId, text.trim()]);
  const storageKey = await pendingChatKey(key);
  const inMemory = pendingChats.get(key);
  const freshMemory = inMemory && now - inMemory.ts <= PENDING_CHAT_TTL_MS ? inMemory : undefined;
  const stored = storageKey ? readStoredPending(storageKey, now) : undefined;
  const entry: PendingChatEntry = stored ?? freshMemory ?? { requestId: createId(), ts: now };
  storePending(key, storageKey, entry);
  const config = readAIConfig();
  const activeModel = config?.enabled ? config : undefined;
  const request = { babyId, text, requestId: entry.requestId, ...(activeModel ? { useClientModel: true } : {}) };
  const deadline = Date.now() + CHAT_TIMEOUT_MS;
  const modelController = new AbortController();
  const timer = activeModel ? setTimeout(() => modelController.abort(), CHAT_TIMEOUT_MS) : undefined;
  const submit = (modelResponse?: BotModelResponse) => syncApiRequest<BotChatResponse>(
    "POST",
    "/sync/bot/chat",
    modelResponse ? { ...request, modelResponse } : request,
    modelResponse ? Math.max(1, deadline - Date.now()) : CHAT_TIMEOUT_MS,
  );
  try {
    let result = await submit();
    while ("modelRequest" in result) {
      const { id, messages, tools } = result.modelRequest;
      let reply: NonNullable<BotModelResponse["reply"]>;
      try {
        if (!activeModel) throw new AIServiceError("disabled", "AI 服务已暂停，请重新发送。");
        if (modelController.signal.aborted) throw new AIServiceError("network", "助手响应超时，请重试。");
        reply = await aiChatMessages(messages, { tools, signal: modelController.signal, override: activeModel });
      } catch (error) {
        await syncApiRequest("POST", "/sync/bot/chat", { ...request, modelResponse: { id, reply: null } }, 3_000)
          .catch(() => undefined);
        throw error;
      }
      if (!entry.modelReplySent) {
        entry.modelReplySent = true;
        storePending(key, storageKey, entry);
      }
      result = await submit({ id, reply });
    }
    clearPending(key, storageKey, entry.requestId);
    return result;
  } catch (error) {
    if (
      error instanceof SyncApiError &&
      error.status !== undefined &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408 &&
      error.status !== 429
    ) {
      clearPending(key, storageKey, entry.requestId);
    }
    if (entry.modelReplySent && error instanceof SyncApiError && (error.status === undefined || error.status >= 500)) {
      throw new Error("没收到云端处理结果，请重试同一条消息。", { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const inFlightActions = new Map<
  string,
  Promise<{ ok: boolean; action: BotAction; message?: BotMessage; syncNow: number | null }>
>();

function runActionOnce(
  actionId: string,
  op: "confirm" | "cancel" | "undo",
): Promise<{ ok: boolean; action: BotAction; message?: BotMessage; syncNow: number | null }> {
  const existing = inFlightActions.get(actionId);
  if (existing) return existing;
  const request = syncApiRequest<{
    ok: boolean;
    action: BotAction;
    message?: BotMessage;
    syncNow: number | null;
  }>("POST", `/sync/bot/actions/${encodeURIComponent(actionId)}/${op}`, {}).finally(() => {
    inFlightActions.delete(actionId);
  });
  inFlightActions.set(actionId, request);
  return request;
}

export function confirmBotActionApi(
  actionId: string,
): Promise<{ ok: boolean; action: BotAction; message?: BotMessage; syncNow: number | null }> {
  return runActionOnce(actionId, "confirm");
}

export function cancelBotActionApi(
  actionId: string,
): Promise<{ ok: boolean; action: BotAction; message?: BotMessage; syncNow: number | null }> {
  return runActionOnce(actionId, "cancel");
}

export function undoBotActionApi(
  actionId: string,
): Promise<{ ok: boolean; action: BotAction; message?: BotMessage; syncNow: number | null }> {
  return runActionOnce(actionId, "undo");
}

export function fetchBotMemories(babyId: string): Promise<{ memories: BotMemory[] }> {
  const qs = new URLSearchParams({ babyId });
  return syncApiRequest("GET", `/sync/bot/memories?${qs.toString()}`);
}

export function createBotMemoryApi(input: {
  babyId: string;
  category: MemoryCategory;
  scope: MemoryScope;
  content: string;
}): Promise<{ ok: boolean; memory: BotMemory; deduplicated: boolean }> {
  return syncApiRequest("POST", "/sync/bot/memories", input);
}

export function updateBotMemoryApi(
  id: string,
  input: { category?: MemoryCategory; content?: string },
): Promise<{ ok: boolean; memory: BotMemory }> {
  return syncApiRequest("PATCH", `/sync/bot/memories/${encodeURIComponent(id)}`, input);
}

export function deleteBotMemoryApi(id: string): Promise<{ ok: boolean }> {
  return syncApiRequest("DELETE", `/sync/bot/memories/${encodeURIComponent(id)}`);
}

export function fetchBotRules(babyId: string): Promise<BotRulesResponse> {
  const qs = new URLSearchParams({ babyId });
  return syncApiRequest("GET", `/sync/bot/rules?${qs.toString()}`);
}

export function saveBotRulesApi(
  babyId: string,
  rules: Array<{ ruleKind: ProactiveRuleKind; enabled: boolean; config: BotRuleConfig }>,
): Promise<{ ok: boolean; rules: BotRule[] }> {
  return syncApiRequest("PUT", "/sync/bot/rules", { babyId, rules });
}

export function runProactiveNowApi(
  babyId: string,
): Promise<{ ok: boolean; created: BotMessage[] }> {
  return syncApiRequest("POST", "/sync/bot/proactive/run", {
    babyId,
    force: true,
    ignoreQuietHours: true,
  });
}
