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
interface PendingChatEntry {
  requestId: string;
  ts: number;
  modelReplySent?: boolean;
  others?: PendingChatEntry[];
}

export type BotChatErrorKind = "not_sent" | "unknown" | "rejected";

export class BotChatError extends Error {
  readonly outcome: BotChatErrorKind;
  constructor(message: string, outcome: BotChatErrorKind, cause?: unknown) {
    super(message, { cause });
    this.outcome = outcome;
  }
}

export function classifyBotChatError(error: unknown): BotChatErrorKind {
  if (error instanceof BotChatError || error instanceof SyncApiError) return error.outcome;
  return "unknown";
}

async function pendingChatKey(babyId: string, input: string): Promise<string> {
  try {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([babyId, input.trim()])));
    return "babytime.bot.pending." + Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch (error) {
    throw new BotChatError("无法安全保存请求凭证，请检查浏览器设置。", "unknown", error);
  }
}

function pendingStorage(): Storage {
  try {
    if (typeof localStorage !== "undefined" && localStorage) return localStorage;
  } catch {}
  throw new BotChatError("无法读取请求凭证，请检查浏览器存储设置。", "unknown");
}

function readPending(key: string): PendingChatEntry[] {
  try {
    const storage = pendingStorage();
    const primary = storage.getItem(key);
    const raw = primary ?? (typeof window !== "undefined" ? window.sessionStorage?.getItem(key) : null);
    if (!raw) return [];
    const value = JSON.parse(raw) as PendingChatEntry;
    if (!value || typeof value.requestId !== "string" || typeof value.ts !== "number") throw new Error();
    const entries = [value, ...(Array.isArray(value.others) ? value.others : [])];
    if (entries.some((entry) => typeof entry.requestId !== "string" || typeof entry.ts !== "number")) throw new Error();
    if (primary === null) storage.setItem(key, raw);
    return entries.map(({ requestId, ts, modelReplySent }) => ({ requestId, ts, ...(modelReplySent ? { modelReplySent } : {}) }));
  } catch (error) {
    throw new BotChatError("无法读取请求凭证，请检查浏览器存储设置。", "unknown", error);
  }
}

function writePending(key: string, entries: PendingChatEntry[]): void {
  const value = entries.length ? JSON.stringify({ ...entries[0], ...(entries.length > 1 ? { others: entries.slice(1) } : {}) }) : null;
  try {
    const storage = pendingStorage();
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
  } catch (error) {
    throw new BotChatError("无法保存请求凭证，请检查浏览器存储设置。", "unknown", error);
  }
  try {
    if (value === null) window.sessionStorage?.removeItem(key);
    else window.sessionStorage?.setItem(key, value);
  } catch {}
}

function clearPending(key: string, requestId: string): void {
  writePending(key, readPending(key).filter((entry) => entry.requestId !== requestId));
}

export async function getBotChatRecovery(babyId: string, text: string): Promise<{ requestId: string } | undefined> {
  return (await getBotChatRecoveries(babyId, text))[0];
}

export async function getBotChatRecoveries(babyId: string, text: string): Promise<Array<{ requestId: string }>> {
  return readPending(await pendingChatKey(babyId, text)).map(({ requestId }) => ({ requestId }));
}

export interface BotStatusResponse {
  pushPublicKey?: string | null;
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

export function pendingReminders(): Promise<{ messages: BotMessage[] }> {
  return syncApiRequest("GET", "/sync/bot/reminders/pending");
}

export function resolveReminder(babyId: string, messageId: string): Promise<{ changed: boolean; message: BotMessage }> {
  return syncApiRequest("POST", "/sync/bot/reminders/resolve", {
    babyId, messageId, deviceId: localStorage.getItem("babytime.deviceId"),
  });
}

export function refreshReportApi(babyId: string, messageId: string): Promise<{ message: BotMessage }> {
  return syncApiRequest("POST", "/sync/bot/reports/refresh", { babyId, messageId });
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

export async function sendBotChat(
  babyId: string,
  text: string,
  options: { newOperation?: boolean; requestId?: string; requireChoice?: boolean } = {},
): Promise<BotTurnResult> {
  const key = await pendingChatKey(babyId, text);
  const pending = readPending(key);
  if (pending.length && options.requireChoice && !options.newOperation && !options.requestId)
    throw new BotChatError("有相同内容的消息待核实，请选择重试或单独记录。", "unknown");
  if (options.newOperation && options.requestId) throw new BotChatError("无法同时新建和重试请求。", "unknown");
  const previous = options.newOperation ? undefined : options.requestId
    ? pending.find((item) => item.requestId === options.requestId)
    : pending[0];
  if (options.requestId && !previous) throw new BotChatError("找不到待重试的请求。", "unknown");
  const entry: PendingChatEntry = previous ?? { requestId: createId(), ts: Date.now() };
  if (!previous) writePending(key, [...pending, entry]);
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
    if (typeof navigator !== "undefined" && navigator.onLine === false)
      throw new BotChatError("当前设备离线。", "not_sent");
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
        writePending(key, readPending(key).map((item) => item.requestId === entry.requestId ? entry : item));
      }
      result = await submit({ id, reply });
    }
    clearPending(key, entry.requestId);
    return result;
  } catch (error) {
    const outcome = classifyBotChatError(error);
    if (!previous && !entry.modelReplySent && (outcome === "not_sent" || outcome === "rejected")) {
      clearPending(key, entry.requestId);
      throw new BotChatError(error instanceof Error ? error.message : "请求失败。", outcome, error);
    }
    const message = entry.modelReplySent && outcome === "unknown"
      ? "没收到云端处理结果，请重试同一条消息。"
      : error instanceof Error ? error.message : "没收到云端处理结果，请重试同一条消息。";
    throw new BotChatError(message, "unknown", error);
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
  babyId: string,
  times?: Record<string, string>,
): Promise<{ ok: boolean; action: BotAction; message?: BotMessage; syncNow: number | null }> {
  const existing = inFlightActions.get(actionId);
  if (existing) return existing;
  const request = syncApiRequest<{
    ok: boolean;
    action: BotAction;
    message?: BotMessage;
    syncNow: number | null;
  }>("POST", `/sync/bot/actions/${encodeURIComponent(actionId)}/${op}`, { babyId, times }).finally(() => {
    inFlightActions.delete(actionId);
  });
  inFlightActions.set(actionId, request);
  return request;
}

export function confirmBotActionApi(
  actionId: string,
  babyId: string,
  times?: Record<string, string>,
): Promise<{ ok: boolean; action: BotAction; message?: BotMessage; syncNow: number | null }> {
  return runActionOnce(actionId, "confirm", babyId, times);
}

export function cancelBotActionApi(
  actionId: string,
  babyId: string,
): Promise<{ ok: boolean; action: BotAction; message?: BotMessage; syncNow: number | null }> {
  return runActionOnce(actionId, "cancel", babyId);
}

export function undoBotActionApi(
  actionId: string,
  babyId: string,
): Promise<{ ok: boolean; action: BotAction; message?: BotMessage; syncNow: number | null }> {
  return runActionOnce(actionId, "undo", babyId);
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
