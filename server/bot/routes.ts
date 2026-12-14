import type { IncomingMessage, ServerResponse } from "node:http";
import { cancelBotAction, confirmBotAction, undoBotAction, type BotPushFn } from "./actions.ts";
import { normalizeMemoryInput, saveMemoryEntry } from "./memory.ts";
import { createBotModelExchange } from "./model-exchange.ts";
import { markReportChanges, refreshBotReport } from "./report-refresh.ts";
import type { PushSubscriptionData } from "./push.ts";
import {
  mergedRulesForBaby,
  normalizeRuleConfig,
  PROACTIVE_RULE_DEFINITIONS,
  runProactiveTick,
} from "./proactive.ts";
import { botRequestHash, handleBotChat, readBotTurn, resolveBotProfile } from "./runtime.ts";
import { BotMessageManagementError, type BotStore } from "./store.ts";
import { MAX_MESSAGE_BATCH, type MessageCategory, type MessageOperation, type MessageView } from "../../src/domain/message-management.ts";
import type { ObservationCandidate } from "../../src/domain/observations.ts";
import { BOT_CHAT_MAX_LENGTH, type BotDataSnapshot, type BotModelResponse, type BotTurnResult, type ProactiveRuleKind } from "./types.ts";

type Row = Record<string, unknown>;

interface BodyResult {
  status?: number;
  error?: string;
  body?: Row;
}

export interface BotRouterDeps {
  pushPublicKey?: string | null;
  botStore: BotStore;
  loadData: () => BotDataSnapshot;
  pushRecords: BotPushFn;
  pendingObservations?: (babyId: string) => ObservationCandidate[];
  clock: () => number;
  readJsonBody: (req: IncomingMessage) => Promise<BodyResult>;
  send: (res: ServerResponse, status: number, body: unknown) => void;
}

const isObject = (value: unknown): value is Row =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function isModelResponse(value: unknown): value is BotModelResponse {
  if (!isObject(value) || typeof value.id !== "string") return false;
  const reply = value.reply;
  if (reply === null) return true;
  return isObject(reply) && typeof reply.content === "string" && Array.isArray(reply.toolCalls) &&
    (Boolean(reply.content.trim()) || reply.toolCalls.length > 0) &&
    reply.toolCalls.every((call: unknown) =>
      isObject(call) && typeof call.id === "string" && call.type === "function" &&
      isObject(call.function) && typeof call.function.name === "string" &&
      typeof call.function.arguments === "string",
    );
}

function safeDecodeParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function createBotRouter(deps: BotRouterDeps) {
  const { botStore, loadData, pushRecords, clock, readJsonBody, send } = deps;
  const pendingTurns = new Map<string, {
    babyId: string;
    requestHash: string;
    result: Promise<BotTurnResult>;
    exchange?: ReturnType<typeof createBotModelExchange>;
  }>();

  function clearPendingTurns(): void {
    for (const turn of pendingTurns.values()) turn.exchange?.cancel();
    pendingTurns.clear();
  }

  function sendMessageResult(res: ServerResponse, work: () => unknown) {
    try {
      return send(res, 200, work());
    } catch (error) {
      if (error instanceof BotMessageManagementError) return send(res, error.status, { error: error.message });
      throw error;
    }
  }

  async function handleChat(req: IncomingMessage, res: ServerResponse, now: Date) {
    const parsed = await readJsonBody(req);
    if (parsed.status) return send(res, parsed.status, { error: parsed.error });
    const body = parsed.body!;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return send(res, 400, { error: "请输入消息内容。" });
    if (text.length > BOT_CHAT_MAX_LENGTH) {
      return send(res, 400, { error: `一条消息最多 ${BOT_CHAT_MAX_LENGTH} 字符，请分开发送。` });
    }
    const requestId = body.requestId;
    if (requestId !== undefined && (typeof requestId !== "string" || !/^[\w-]{1,128}$/.test(requestId))) {
      return send(res, 400, { error: "请求标识格式不正确。" });
    }
    const { modelResponse } = body;
    const useClientModel = body.useClientModel === true;
    if ((modelResponse !== undefined || useClientModel) && !requestId) {
      return send(res, 400, { error: "AI 对话缺少请求标识。" });
    }
    if (modelResponse !== undefined && !isModelResponse(modelResponse)) {
      return send(res, 400, { error: "模型回复格式不正确。" });
    }

    if (body.babyId !== undefined && (typeof body.babyId !== "string" || !body.babyId.trim())) {
      return send(res, 400, { error: "宝宝档案标识无效。" });
    }
    const data = loadData();
    if (!body.babyId && data.profiles.length > 1) return send(res, 400, { error: "请先选择宝宝。" });
    const { babyId, profile } = resolveBotProfile(data, body.babyId as string | undefined);
    if (!profile) return send(res, 404, { error: "找不到宝宝档案，请同步后重新选择。" });
    const requestHash = requestId ? botRequestHash(babyId, text) : "";
    const pending = requestId ? pendingTurns.get(requestId) : undefined;
    if (pending && pending.requestHash !== requestHash) {
      return send(res, 409, { error: "请求标识已用于另一条消息。" });
    }
    if (modelResponse && !pending) {
      const completed = readBotTurn(botStore, requestId!, requestHash);
      if (completed) return send(res, 200, completed);
      return send(res, 409, { error: "这轮 AI 对话已超时或中断，请重新发送。" });
    }

    let turn = pending;
    if (turn?.exchange && !useClientModel && !modelResponse) {
      turn.exchange.cancel();
      pendingTurns.delete(requestId!);
      turn = undefined;
    }
    if (!turn) {
      const exchange = useClientModel ? createBotModelExchange() : undefined;
      const result = handleBotChat({ babyId, text, requestId, now }, {
        botStore, loadData, pushRecords, chat: exchange?.chat, signal: exchange?.signal,
      });
      turn = { babyId, requestHash, result, exchange };
      if (requestId) {
        pendingTurns.set(requestId, turn);
        const cleanup = () => {
          if (pendingTurns.get(requestId)?.result === result) pendingTurns.delete(requestId);
        };
        void result.then(cleanup, cleanup);
      }
    }
    if (modelResponse) {
      if (!turn.exchange) return send(res, 409, { error: "这轮对话未请求模型回复。" });
      if (turn.exchange.submit(modelResponse) === "cancelled") {
        await turn.result.catch(() => undefined);
        return send(res, 200, { ok: true });
      }
    }
    return send(res, 200, await (turn.exchange
      ? Promise.race([turn.result, turn.exchange.next()])
      : turn.result));
  }

  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    params: URLSearchParams,
  ) {
    const now = new Date(clock());
    if (path === "/sync/bot/status" && req.method === "GET") {
      return send(res, 200, {
        ok: true,
        clientModelSupported: true,
        pushPublicKey: deps.pushPublicKey ?? null,
        unreadByBaby: botStore.unreadByBaby(),
      });
    }
    if (req.method === "POST" && (path === "/sync/bot/push/subscribe" || path === "/sync/bot/push/unsubscribe")) {
      const parsed = await readJsonBody(req);
      if (parsed.status) return send(res, parsed.status, { error: parsed.error });
      const body = parsed.body!;
      if (path.endsWith("/unsubscribe")) {
        if (typeof body.endpoint !== "string") return send(res, 400, { error: "缺少订阅地址。" });
        botStore.delivery.unsubscribeEndpoint(body.endpoint);
      } else {
        if (!deps.pushPublicKey) return send(res, 409, { error: "家庭服务器还没有开启系统通知。" });
        try {
          botStore.delivery.subscribe(body as unknown as PushSubscriptionData);
        } catch {
          return send(res, 400, { error: "此设备的推送订阅无效或暂不支持。" });
        }
      }
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET" && path === "/sync/bot/reminders/pending") {
      const ids = loadData().profiles.flatMap(profile => profile.id ? [profile.id] : []);
      return send(res, 200, { messages: botStore.pendingReminders(ids) });
    }
    if (req.method === "POST" && (path === "/sync/bot/reminders/resolve" || path === "/sync/bot/reports/refresh")) {
      const parsed = await readJsonBody(req);
      if (parsed.status) return send(res, parsed.status, { error: parsed.error });
      const { babyId, messageId, deviceId } = parsed.body!;
      if (typeof babyId !== "string" || typeof messageId !== "string") {
        return send(res, 400, { error: "请选择宝宝和消息。" });
      }
      const data = loadData();
      if (path.endsWith("/refresh")) {
        const message = refreshBotReport(botStore, data, babyId, messageId, now);
        return message ? send(res, 200, { message }) : send(res, 404, { error: "报告不存在或已删除。" });
      }
      const item = botStore.getMessage(messageId);
      if (!data.profiles.some(profile => profile.id === babyId) || item?.babyId !== babyId ||
          item.source !== "proactive" || item.deletedMs != null || item.archivedMs != null) {
        return send(res, 404, { error: "找不到当前宝宝的提醒。" });
      }
      const actor = typeof deviceId === "string" && /^[\w-]{1,128}$/.test(deviceId) ? deviceId : "family";
      const changed = botStore.delivery.markProcessed(babyId, messageId, actor);
      return send(res, 200, { changed, message: botStore.getMessage(messageId) });
    }
    if (path === "/sync/bot/feed" && req.method === "GET") {
      const babyId = params.get("babyId") || loadData().profiles[0]?.id || "default";
      return sendMessageResult(res, () => {
        const page = botStore.listMessagePage(babyId, {
          state: (params.get("state") ?? "active") as MessageView,
          category: (params.get("category") ?? "all") as MessageCategory,
          before: params.get("before") ?? undefined,
          limit: Number(params.get("limit") ?? 60),
        });
        const messages = page.messages.some(message => message.meta.report)
          ? markReportChanges(page.messages, loadData(), babyId, now) : page.messages;
        return { babyId, ...page, messages, unread: botStore.unreadByBaby()[babyId] ?? 0 };
      });
    }
    if (path === "/sync/bot/feed/read" && req.method === "POST") {
      const parsed = await readJsonBody(req);
      if (parsed.status) return send(res, parsed.status, { error: parsed.error });
      const babyId = typeof parsed.body?.babyId === "string" ? parsed.body.babyId : "";
      if (!babyId) return send(res, 400, { error: "缺少 babyId。" });
      return sendMessageResult(res, () => ({
        ok: true,
        readCount: parsed.body!.ids === undefined
          ? botStore.markRead(babyId, clock())
          : botStore.markMessagesRead(babyId, parsed.body!.ids as string[]),
      }));
    }
    if (path === "/sync/bot/messages/batch" && req.method === "POST") {
      const parsed = await readJsonBody(req);
      if (parsed.status) return send(res, parsed.status, { error: parsed.error });
      const body = parsed.body!;
      const babyId = typeof body.babyId === "string" ? body.babyId : "";
      if (!babyId || !Array.isArray(body.ids) || !body.ids.length || body.ids.length > MAX_MESSAGE_BATCH || body.ids.some((id) => typeof id !== "string" || !id.trim()) || !["archive", "restore", "delete"].includes(body.operation as string)) {
        return send(res, 400, { error: `请选择 1 至 ${MAX_MESSAGE_BATCH} 条消息和有效操作。` });
      }
      if ([...pendingTurns.values()].some((turn) => turn.babyId === babyId)) {
        return send(res, 409, { error: "助手正在完成这位宝宝的对话，请稍后整理消息。" });
      }
      return sendMessageResult(res, () => botStore.manageMessages(babyId, body.ids as string[], body.operation as MessageOperation));
    }
    if (path === "/sync/bot/chat" && req.method === "POST") return handleChat(req, res, now);
    const actionMatch = /^\/sync\/bot\/actions\/([^/]+)\/(confirm|cancel|undo)$/.exec(path);
    if (actionMatch && req.method === "POST") {
      const actionId = safeDecodeParam(actionMatch[1]!);
      if (!actionId) return send(res, 400, { error: "参数编码不正确。" });
      const op = actionMatch[2]!;
      const parsed = await readJsonBody(req);
      if (parsed.status) return send(res, parsed.status, { error: parsed.error });
      const { babyId, times } = parsed.body!;
      const action = botStore.getAction(actionId);
      if (!action) return send(res, 404, { error: "找不到这个操作。" });
      const { profiles } = loadData();
      if (babyId === undefined && profiles.length > 1) return send(res, 400, { error: "请先选择宝宝。" });
      if ((babyId !== undefined && babyId !== action.babyId) || !profiles.some(profile => profile.id === action.babyId)) {
        return send(res, 409, { error: "宝宝档案已变化，请同步后重新选择。" });
      }
      if (times !== undefined && (op !== "confirm" || !isObject(times) || Object.values(times).some(time => typeof time !== "string"))) {
        return send(res, 400, { error: "请核对每条记录的发生时间。" });
      }
      if (op === "cancel") {
        const resCancel = cancelBotAction(actionId, botStore);
        if (!resCancel.ok) return send(res, resCancel.status, { error: resCancel.error });
        const message = botStore.getMessage(resCancel.action.messageId);
        return send(res, 200, { ok: true, action: resCancel.action, message, syncNow: null });
      }
      const resOp =
        op === "confirm"
          ? confirmBotAction(actionId, { botStore, loadData, pushRecords, now, times: times as Record<string, string> | undefined })
          : undoBotAction(actionId, { botStore, loadData, pushRecords, now });
      if (!resOp.ok) return send(res, resOp.status, { error: resOp.error });
      const message = botStore.getMessage(resOp.action.messageId);
      return send(res, 200, { ok: true, action: resOp.action, message, syncNow: resOp.syncNow });
    }
    if (path === "/sync/bot/memories" && req.method === "GET") {
      const babyId = params.get("babyId") || undefined;
      return send(res, 200, { memories: botStore.listMemories(babyId) });
    }
    if (path === "/sync/bot/memories" && req.method === "POST") {
      const parsed = await readJsonBody(req);
      if (parsed.status) return send(res, parsed.status, { error: parsed.error });
      const body = parsed.body!;
      const babyId = typeof body.babyId === "string" ? body.babyId : "";
      const saved = saveMemoryEntry(botStore, {
        babyId,
        category: body.category,
        scope: body.scope,
        content: body.content,
      });
      if (!saved.ok) return send(res, 400, { error: saved.error });
      return send(res, 200, { ok: true, memory: saved.memory, deduplicated: saved.deduplicated });
    }
    const memMatch = /^\/sync\/bot\/memories\/([^/]+)$/.exec(path);
    if (memMatch && req.method === "PATCH") {
      const parsed = await readJsonBody(req);
      if (parsed.status) return send(res, parsed.status, { error: parsed.error });
      const id = safeDecodeParam(memMatch[1]!);
      if (!id) return send(res, 400, { error: "参数编码不正确。" });
      const body = parsed.body!;
      const existing = botStore.getMemory(id);
      if (!existing) return send(res, 404, { error: "找不到这条记忆。" });
      const nextCategory = body.category !== undefined ? body.category : existing.category;
      const nextScope =
        body.scope !== undefined
          ? body.scope
          : nextCategory === "family"
            ? "family"
            : existing.scope;
      const normalized = normalizeMemoryInput({
        babyId: existing.babyId || loadData().profiles[0]?.id || "default",
        category: nextCategory,
        scope: nextScope,
        content: body.content !== undefined ? body.content : existing.content,
      });
      if (!normalized.ok) return send(res, 400, { error: normalized.error });
      const duplicate = botStore
        .listMemories(normalized.babyId || undefined)
        .find(
          (item) =>
            item.id !== id &&
            item.scope === normalized.scope &&
            item.babyId === normalized.babyId &&
            item.category === normalized.category &&
            item.content === normalized.content,
        );
      if (duplicate) {
        botStore.deleteMemory(id);
        return send(res, 200, { ok: true, memory: duplicate });
      }
      const updated = botStore.updateMemory(
        id,
        normalized.category,
        normalized.content,
        normalized.scope,
        normalized.babyId,
      );
      return send(res, 200, { ok: true, memory: updated });
    }
    if (memMatch && req.method === "DELETE") {
      const id = safeDecodeParam(memMatch[1]!);
      if (!id) return send(res, 400, { error: "参数编码不正确。" });
      if (!botStore.deleteMemory(id)) return send(res, 404, { error: "找不到这条记忆。" });
      return send(res, 200, { ok: true });
    }
    if (path === "/sync/bot/rules" && req.method === "GET") {
      const babyId = params.get("babyId") || loadData().profiles[0]?.id || "default";
      return send(res, 200, {
        babyId,
        rules: mergedRulesForBaby(botStore, babyId),
        definitions: PROACTIVE_RULE_DEFINITIONS,
      });
    }
    if (path === "/sync/bot/rules" && req.method === "PUT") {
      const parsed = await readJsonBody(req);
      if (parsed.status) return send(res, parsed.status, { error: parsed.error });
      const body = parsed.body!;
      const babyId = typeof body.babyId === "string" ? body.babyId : "";
      if (!babyId || !Array.isArray(body.rules)) return send(res, 400, { error: "参数不正确。" });
      const validKinds = new Set(PROACTIVE_RULE_DEFINITIONS.map((d) => d.ruleKind));
      for (const item of body.rules) {
        if (!isObject(item) || !validKinds.has(item.ruleKind as ProactiveRuleKind)) continue;
        const ruleKind = item.ruleKind as ProactiveRuleKind;
        botStore.upsertRule(
          babyId,
          ruleKind,
          Boolean(item.enabled),
          normalizeRuleConfig(ruleKind, isObject(item.config) ? item.config : {}),
        );
      }
      return send(res, 200, { ok: true, rules: mergedRulesForBaby(botStore, babyId) });
    }
    if (path === "/sync/bot/proactive/run" && req.method === "POST") {
      const parsed = await readJsonBody(req);
      if (parsed.status) return send(res, parsed.status, { error: parsed.error });
      const body = parsed.body!;
      const babyId = typeof body.babyId === "string" ? body.babyId : undefined;
      const created = await runProactiveTick(
        { botStore, loadData, pendingObservations: deps.pendingObservations },
        now,
        { babyId, force: body.force === true, ignoreQuietHours: body.ignoreQuietHours === true },
      );
      return send(res, 200, { ok: true, created });
    }
    return send(res, 404, { error: "没有这个 Bot 接口。" });
  }

  return { handle, clearPendingTurns };
}
