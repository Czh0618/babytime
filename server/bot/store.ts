import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { openDeliveryStore } from "./delivery.ts";
import { MAX_MESSAGE_BATCH, type MessageOperation } from "../../src/domain/message-management.ts";
import type {
  BotAction,
  BotActionKind,
  BotActionStatus,
  BotCard,
  BotFeedOptions,
  BotFeedPage,
  BotMemory,
  BotMessage,
  BotMessageMeta,
  BotMessageManagementResult,
  BotRole,
  BotRule,
  BotRuleConfig,
  BotSource,
  BotTurnResult,
  MemoryCategory,
  MemoryScope,
  ProactiveRuleKind,
} from "./types.ts";

type Row = Record<string, unknown>;

export class BotMessageManagementError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function openBotStore(db: DatabaseSync, clock: () => number = Date.now) {
  db.exec(`
    create table if not exists bot_messages (
      id text primary key,
      baby_id text not null,
      role text not null,
      content text not null,
      cards_json text,
      action_id text,
      source text not null default 'chat',
      meta_json text,
      created_ms integer not null,
      read_ms integer,
      archived_ms integer,
      deleted_ms integer
    );
    create index if not exists bot_messages_baby_created on bot_messages (baby_id, created_ms);

    create table if not exists bot_actions (
      id text primary key,
      message_id text not null,
      baby_id text not null,
      status text not null,
      action_kind text not null,
      target_kind text not null,
      target_id text not null,
      before_json text,
      after_json text,
      before_summary text,
      after_summary text,
      summary text not null,
      created_ms integer not null,
      resolved_ms integer
    );
    create index if not exists bot_actions_msg on bot_actions (message_id);

    create table if not exists bot_memories (
      id text primary key,
      scope text not null,
      baby_id text not null default '',
      category text not null,
      content text not null,
      source_msg_id text,
      updated_ms integer not null,
      deleted integer not null default 0
    );
    create index if not exists bot_memories_scope on bot_memories (scope, baby_id, deleted);

    create table if not exists bot_rules (
      id text primary key,
      baby_id text not null,
      rule_kind text not null,
      enabled integer not null default 1,
      config_json text not null,
      last_fired_key text,
      updated_ms integer not null,
      unique (baby_id, rule_kind)
    );

    create table if not exists bot_turns (
      request_id text primary key,
      request_hash text not null,
      user_message_id text not null references bot_messages(id) on delete cascade,
      assistant_message_id text not null references bot_messages(id) on delete cascade,
      sync_now integer
    );
  `);

  const delivery = openDeliveryStore(db, clock);
  const messageColumns = new Set((db.prepare("pragma table_info(bot_messages)").all() as Row[]).map((column) => column.name));
  for (const column of ["archived_ms", "deleted_ms"]) {
    if (!messageColumns.has(column)) db.exec(`alter table bot_messages add column ${column} integer`);
  }
  db.exec("create index if not exists bot_messages_visible_created on bot_messages (baby_id, deleted_ms, archived_ms, created_ms, id)");

  const q = {
    getMessage: db.prepare("select * from bot_messages where id = ?"),
    getTurn: db.prepare("select * from bot_turns where request_id = ?"),
    insertTurn: db.prepare("insert into bot_turns values (?, ?, ?, ?, ?)"),
    insertMsg: db.prepare(`insert into bot_messages
      (id, baby_id, role, content, cards_json, action_id, source, meta_json, created_ms, read_ms)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    updateMsgAction: db.prepare("update bot_messages set action_id = ? where id = ?"),
    updateMsgMeta: db.prepare("update bot_messages set meta_json = ?, cards_json = ? where id = ?"),
    updateMsgContent: db.prepare("update bot_messages set content = ?, cards_json = ? where id = ?"),
    listMsgs: db.prepare(`select * from bot_messages where baby_id = ? and archived_ms is null and deleted_ms is null order by created_ms desc, id desc limit ?`),
    markRead: db.prepare(
      "update bot_messages set read_ms = ? where baby_id = ? and read_ms is null and created_ms <= ? and archived_ms is null and deleted_ms is null",
    ),
    markMessageRead: db.prepare("update bot_messages set read_ms = ? where id = ? and baby_id = ? and read_ms is null and archived_ms is null and deleted_ms is null"),
    unreadCounts: db.prepare(
      "select baby_id, count(*) as cnt from bot_messages where role = 'assistant' and read_ms is null and archived_ms is null and deleted_ms is null group by baby_id",
    ),
    pendingMessageAction: db.prepare("select 1 from bot_actions where message_id = ? and status = 'pending' limit 1"),
    archiveMessage: db.prepare("update bot_messages set archived_ms = ?, read_ms = coalesce(read_ms, ?) where id = ? and archived_ms is null and deleted_ms is null"),
    restoreMessage: db.prepare("update bot_messages set archived_ms = null where id = ? and deleted_ms is null"),
    deleteMessage: db.prepare("update bot_messages set deleted_ms = ?, read_ms = coalesce(read_ms, ?), content = '', cards_json = '[]', meta_json = '{}', action_id = null where id = ? and deleted_ms is null"),
    insertAction: db.prepare(`insert into bot_actions
      (id, message_id, baby_id, status, action_kind, target_kind, target_id, before_json, after_json, before_summary, after_summary, summary, created_ms, resolved_ms)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    getAction: db.prepare("select * from bot_actions where id = ?"),
    updateActionStatus: db.prepare(`update bot_actions set status = ?, resolved_ms = ?,
      before_json = coalesce(?, before_json), after_json = coalesce(?, after_json),
      after_summary = coalesce(?, after_summary), summary = coalesce(?, summary) where id = ?`),
    listMemoriesByBaby: db.prepare(
      "select * from bot_memories where deleted = 0 and ((scope = 'baby' and baby_id = ?) or scope = 'family') order by updated_ms desc",
    ),
    listAllMemories: db.prepare(
      "select * from bot_memories where deleted = 0 order by updated_ms desc",
    ),
    getMemory: db.prepare("select * from bot_memories where id = ? and deleted = 0"),
    insertMemory: db.prepare(`insert into bot_memories
      (id, scope, baby_id, category, content, source_msg_id, updated_ms, deleted)
      values (?, ?, ?, ?, ?, ?, ?, 0)`),
    updateMemory: db.prepare(
      "update bot_memories set scope = ?, baby_id = ?, category = ?, content = ?, updated_ms = ? where id = ? and deleted = 0",
    ),
    deleteMemory: db.prepare("update bot_memories set deleted = 1, updated_ms = ? where id = ?"),
    listRules: db.prepare("select * from bot_rules where baby_id = ?"),
    upsertRule: db.prepare(`insert into bot_rules
      (id, baby_id, rule_kind, enabled, config_json, last_fired_key, updated_ms)
      values (?, ?, ?, ?, ?, ?, ?)
      on conflict (baby_id, rule_kind) do update set
      enabled = excluded.enabled, config_json = excluded.config_json, updated_ms = excluded.updated_ms`),
    getRule: db.prepare("select * from bot_rules where baby_id = ? and rule_kind = ?"),
    markRuleFired: db.prepare(`insert into bot_rules
      (id, baby_id, rule_kind, enabled, config_json, last_fired_key, updated_ms)
      values (?, ?, ?, 1, ?, ?, ?)
      on conflict (baby_id, rule_kind) do update set
      last_fired_key = excluded.last_fired_key, updated_ms = excluded.updated_ms`),
  };

  let lastMs = 0;
  const tick = () => {
    lastMs = Math.max(clock(), lastMs + 1);
    return lastMs;
  };

  function rowToAction(row: Row): BotAction {
    const items = row.status === "pending" && row.action_kind === "create"
      ? parseJson<unknown>(row.after_json, []) : [];
    const timePrompts = Array.isArray(items) ? items.flatMap(item =>
      item?.kind === "entry" && item.payload?.capturedAt === ""
        ? [{ id: item.payload.id, hint: item.payload.care?.sourceText || item.payload.title }]
        : []) : [];
    return {
      ...(timePrompts.length ? { timePrompts } : {}),
      id: String(row.id),
      messageId: String(row.message_id),
      babyId: String(row.baby_id),
      status: row.status as BotActionStatus,
      actionKind: row.action_kind as BotActionKind,
      targetKind: "entry",
      targetId: String(row.target_id),
      beforeJson: typeof row.before_json === "string" ? row.before_json : null,
      afterJson: typeof row.after_json === "string" ? row.after_json : null,
      ...(typeof row.before_summary === "string" ? { beforeSummary: row.before_summary } : {}),
      ...(typeof row.after_summary === "string" ? { afterSummary: row.after_summary } : {}),
      summary: String(row.summary),
      createdMs: Number(row.created_ms),
      resolvedMs: typeof row.resolved_ms === "number" ? row.resolved_ms : null,
    };
  }

  function rowToMessage(row: Row): BotMessage {
    const deleted = row.deleted_ms != null;
    const processed = !deleted && row.source === "proactive"
      ? delivery.getProcessed(String(row.baby_id), String(row.id)) : null;
    const actionId = !deleted && typeof row.action_id === "string" ? row.action_id : null;
    const actionRow = actionId ? (q.getAction.get(actionId) as Row | undefined) : undefined;
    const parsedMeta = parseJson<unknown>(row.meta_json, {});
    const rawMeta: BotMessageMeta = !deleted && parsedMeta !== null && typeof parsedMeta === "object" && !Array.isArray(parsedMeta)
      ? parsedMeta as BotMessageMeta : {};
    const meta: BotMessageMeta = Array.isArray(rawMeta.savedMemories) && rawMeta.savedMemories.length
      ? {
          ...rawMeta,
          savedMemories: rawMeta.savedMemories.filter((mem) => Boolean(q.getMemory.get(mem.id))),
        }
      : rawMeta;
    return {
      ...(processed ? { processedMs: processed.processedMs } : {}),
      id: String(row.id),
      babyId: String(row.baby_id),
      role: row.role as BotRole,
      content: deleted ? "" : String(row.content),
      cards: deleted ? [] : parseJson<BotCard[]>(row.cards_json, []),
      actionId,
      ...(actionRow ? { action: rowToAction(actionRow) } : {}),
      source: (row.source as BotSource) || "chat",
      meta,
      createdMs: Number(row.created_ms),
      readMs: typeof row.read_ms === "number" ? row.read_ms : null,
      archivedMs: typeof row.archived_ms === "number" ? row.archived_ms : null,
      deletedMs: typeof row.deleted_ms === "number" ? row.deleted_ms : null,
    };
  }

  function rowToMemory(row: Row): BotMemory {
    return {
      id: String(row.id),
      scope: row.scope as MemoryScope,
      babyId: String(row.baby_id),
      category: row.category as MemoryCategory,
      content: String(row.content),
      sourceMsgId: typeof row.source_msg_id === "string" ? row.source_msg_id : null,
      updatedMs: Number(row.updated_ms),
    };
  }

  function rowToRule(row: Row): BotRule {
    return {
      id: String(row.id),
      babyId: String(row.baby_id),
      ruleKind: row.rule_kind as ProactiveRuleKind,
      enabled: Boolean(row.enabled),
      config: parseJson<BotRuleConfig>(row.config_json, {}),
      lastFiredKey: typeof row.last_fired_key === "string" ? row.last_fired_key : null,
      updatedMs: Number(row.updated_ms),
    };
  }

  function addMessage(input: {
    id?: string;
    babyId: string;
    role: BotRole;
    content: string;
    cards?: BotCard[];
    actionId?: string | null;
    source?: BotSource;
    meta?: BotMessageMeta;
    read?: boolean;
  }): BotMessage {
    const id = input.id ?? randomUUID();
    const now = tick();
    const readMs = input.read || input.role === "user" ? now : null;
    q.insertMsg.run(
      id,
      input.babyId,
      input.role,
      input.content,
      JSON.stringify(input.cards ?? []),
      input.actionId ?? null,
      input.source ?? "chat",
      JSON.stringify(input.meta ?? {}),
      now,
      readMs,
    );
    return {
      id,
      babyId: input.babyId,
      role: input.role,
      content: input.content,
      cards: input.cards ?? [],
      actionId: input.actionId ?? null,
      source: input.source ?? "chat",
      meta: input.meta ?? {},
      createdMs: now,
      readMs,
      archivedMs: null,
      deletedMs: null,
    };
  }

  function setMessageAction(messageId: string, actionId: string) {
    q.updateMsgAction.run(actionId, messageId);
  }

  function updateMessageMeta(messageId: string, meta: BotMessageMeta, cards: BotCard[]) {
    q.updateMsgMeta.run(JSON.stringify(meta), JSON.stringify(cards), messageId);
  }

  function updateMessageContent(messageId: string, content: string, cards: BotCard[]) {
    q.updateMsgContent.run(content, JSON.stringify(cards), messageId);
  }

  function listMessages(babyId: string, limit = 60): BotMessage[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = q.listMsgs.all(babyId, safeLimit) as Row[];
    return rows.reverse().map(rowToMessage);
  }

  function listMessagePage(babyId: string, options: BotFeedOptions = {}): BotFeedPage {
    const { state = "active", category = "all", limit = 60, before } = options;
    if (!["active", "archived"].includes(state) || !["all", "chat", "reminders", "reports"].includes(category)) {
      throw new BotMessageManagementError(400, "消息筛选参数不正确。");
    }
    if (!Number.isSafeInteger(limit) || limit < 1) throw new BotMessageManagementError(400, "消息条数必须是正整数。");
    let cursor: [number, string] | undefined;
    if (before !== undefined) {
      try {
        if (!before || before.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(before)) throw new Error();
        const value: unknown = JSON.parse(Buffer.from(before, "base64url").toString());
        if (!Array.isArray(value) || value.length !== 2 || !Number.isSafeInteger(value[0]) || value[0] < 0 || typeof value[1] !== "string" || !value[1]) throw new Error();
        cursor = value as [number, string];
      } catch {
        throw new BotMessageManagementError(400, "消息分页位置无效，请重新加载。");
      }
    }
    const safeMeta = "case when json_valid(meta_json) then meta_json else '{}' end";
    const messageCategory = `case when json_type(${safeMeta}, '$.report') = 'object' or json_extract(${safeMeta}, '$.ruleKind') in ('daily_digest', 'weekly_digest', 'monthly_digest', 'handoff_summary') then 'reports' when source = 'proactive' then 'reminders' else 'chat' end`;
    const safeLimit = Math.min(MAX_MESSAGE_BATCH, limit);
    const statement = db.prepare(`select * from bot_messages where baby_id = ? and deleted_ms is null
      and archived_ms is ${state === "archived" ? "not null" : "null"}
      and (? = 'all' or ${messageCategory} = ?)
      ${cursor ? "and (created_ms < ? or (created_ms = ? and id < ?))" : ""}
      order by created_ms desc, id desc limit ?`);
    const params = [babyId, category, category, ...(cursor ? [cursor[0], cursor[0], cursor[1]] : []), safeLimit + 1];
    const rows = statement.all(...params) as Row[];
    const hasMore = rows.length > safeLimit;
    const page = rows.slice(0, safeLimit);
    const oldest = page.at(-1);
    return {
      messages: page.reverse().map(rowToMessage),
      hasMore,
      nextCursor: hasMore && oldest ? Buffer.from(JSON.stringify([oldest.created_ms, oldest.id])).toString("base64url") : null,
    };
  }

  function manageMessages(babyId: string, ids: string[], operation: MessageOperation): BotMessageManagementResult {
    if (!babyId || !Array.isArray(ids) || !ids.length || ids.length > MAX_MESSAGE_BATCH || ids.some((id) => typeof id !== "string" || !id.trim()) || !["archive", "restore", "delete"].includes(operation)) {
      throw new BotMessageManagementError(400, `请选择 1 至 ${MAX_MESSAGE_BATCH} 条消息和有效操作。`);
    }
    const selected = [...new Set(ids)];
    return transaction(() => {
      for (const id of selected) {
        const message = getMessage(id);
        if (!message || message.babyId !== babyId) throw new BotMessageManagementError(404, "找不到所选消息，请刷新后重试。");
        if (message.deletedMs != null) {
          if (operation === "delete") continue;
          throw new BotMessageManagementError(409, "已删除的消息不能恢复或归档。");
        }
        if (operation !== "restore" && q.pendingMessageAction.get(id)) {
          throw new BotMessageManagementError(409, "所选消息有待确认操作，请先确认或取消。");
        }
      }
      const now = tick();
      for (const id of selected) {
        if (operation === "archive") q.archiveMessage.run(now, now, id);
        else if (operation === "restore") q.restoreMessage.run(id);
        else q.deleteMessage.run(now, now, id);
        if (operation !== "restore") delivery.cancelMessage(id);
      }
      return { ok: true, ids: selected, operation, unread: unreadByBaby()[babyId] ?? 0 };
    });
  }

  function getMessage(id: string): BotMessage | undefined {
    const row = q.getMessage.get(id) as Row | undefined;
    return row ? rowToMessage(row) : undefined;
  }

  function pendingReminders(babyIds: string[]): BotMessage[] {
    return (db.prepare(`select m.* from bot_messages m
      left join bot_processed_messages p on p.message_id=m.id
      where m.source='proactive' and m.deleted_ms is null and m.archived_ms is null
        and m.baby_id in (select value from json_each(?)) and p.message_id is null
      order by m.created_ms desc, m.id desc limit 30`).all(JSON.stringify(babyIds)) as Row[]).map(rowToMessage);
  }

  function markRead(babyId: string, beforeMs = clock()): number {
    const info = q.markRead.run(clock(), babyId, beforeMs);
    return Number(info.changes ?? 0);
  }

  function markMessagesRead(babyId: string, ids: string[]): number {
    if (!Array.isArray(ids) || ids.length > MAX_MESSAGE_BATCH || ids.some((id) => typeof id !== "string" || !id.trim())) {
      throw new BotMessageManagementError(400, "已读消息参数不正确。");
    }
    return transaction(() => [...new Set(ids)].reduce((count, id) => count + Number(q.markMessageRead.run(clock(), id, babyId).changes), 0));
  }

  function unreadByBaby(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const row of q.unreadCounts.all() as Row[]) {
      out[String(row.baby_id)] = Number(row.cnt);
    }
    return out;
  }

  function createAction(input: {
    messageId: string;
    babyId: string;
    status: BotActionStatus;
    actionKind: BotActionKind;
    targetId: string;
    beforeJson: string | null;
    afterJson: string | null;
    beforeSummary?: string;
    afterSummary?: string;
    summary: string;
  }): BotAction {
    const id = randomUUID();
    const now = tick();
    const resolvedMs = input.status === "pending" ? null : now;
    q.insertAction.run(
      id,
      input.messageId,
      input.babyId,
      input.status,
      input.actionKind,
      "entry",
      input.targetId,
      input.beforeJson,
      input.afterJson,
      input.beforeSummary ?? null,
      input.afterSummary ?? null,
      input.summary,
      now,
      resolvedMs,
    );
    q.updateMsgAction.run(id, input.messageId);
    return getAction(id)!;
  }

  function getAction(id: string): BotAction | undefined {
    const row = q.getAction.get(id) as Row | undefined;
    return row ? rowToAction(row) : undefined;
  }

  function updateActionStatus(
    id: string,
    status: BotActionStatus,
    snapshots?: Pick<BotAction, "beforeJson" | "afterJson"> & { correctedSummary?: string },
  ): BotAction | undefined {
    const now = tick();
    const corrected = snapshots?.correctedSummary ?? null;
    q.updateActionStatus.run(status, now, snapshots?.beforeJson ?? null, snapshots?.afterJson ?? null, corrected, corrected, id);
    return getAction(id);
  }

  function transaction<T>(work: () => T): T {
    db.exec("savepoint bot_write");
    try {
      const result = work();
      db.exec("release bot_write");
      return result;
    } catch (error) {
      db.exec("rollback to bot_write; release bot_write");
      throw error;
    }
  }

  function getTurn(requestId: string): { hash: string; result: BotTurnResult } | undefined {
    const row = q.getTurn.get(requestId) as Row | undefined;
    if (!row) return undefined;
    const user = q.getMessage.get(String(row.user_message_id)) as Row | undefined;
    const assistant = q.getMessage.get(String(row.assistant_message_id)) as Row | undefined;
    if (!user || !assistant) return undefined;
    return {
      hash: String(row.request_hash),
      result: {
        userMessage: rowToMessage(user),
        assistantMessage: rowToMessage(assistant),
        syncNow: typeof row.sync_now === "number" ? row.sync_now : null,
      },
    };
  }

  function reset(): void {
    delivery.reset();
    db.exec("delete from bot_turns; delete from bot_actions; delete from bot_messages; delete from bot_memories; delete from bot_rules;");
  }

  function rememberTurn(requestId: string, hash: string, turn: BotTurnResult): void {
    q.insertTurn.run(requestId, hash, turn.userMessage.id, turn.assistantMessage.id, turn.syncNow);
  }

  function listMemories(babyId?: string): BotMemory[] {
    const rows = (babyId ? q.listMemoriesByBaby.all(babyId) : q.listAllMemories.all()) as Row[];
    return rows.map(rowToMemory);
  }

  function getMemory(id: string): BotMemory | undefined {
    const row = q.getMemory.get(id) as Row | undefined;
    return row ? rowToMemory(row) : undefined;
  }

  function insertMemory(input: {
    scope: MemoryScope;
    babyId: string;
    category: MemoryCategory;
    content: string;
    sourceMsgId?: string | null;
  }): BotMemory {
    const id = randomUUID();
    const now = tick();
    const storedBabyId = input.scope === "family" ? "" : input.babyId;
    q.insertMemory.run(
      id,
      input.scope,
      storedBabyId,
      input.category,
      input.content,
      input.sourceMsgId ?? null,
      now,
    );
    return {
      id,
      scope: input.scope,
      babyId: storedBabyId,
      category: input.category,
      content: input.content,
      sourceMsgId: input.sourceMsgId ?? null,
      updatedMs: now,
    };
  }

  function updateMemory(
    id: string,
    category: MemoryCategory,
    content: string,
    scope?: MemoryScope,
    babyId?: string,
  ): BotMemory | undefined {
    const current = getMemory(id);
    if (!current) return undefined;
    const nextScope = scope ?? (category === "family" ? "family" : current.scope);
    const nextBabyId = nextScope === "family" ? "" : (babyId ?? current.babyId);
    const now = tick();
    q.updateMemory.run(nextScope, nextBabyId, category, content, now, id);
    return getMemory(id);
  }

  function deleteMemory(id: string): boolean {
    const info = q.deleteMemory.run(tick(), id);
    return Number(info.changes ?? 0) > 0;
  }

  function listRules(babyId: string): BotRule[] {
    return (q.listRules.all(babyId) as Row[]).map(rowToRule);
  }

  function getRule(babyId: string, ruleKind: ProactiveRuleKind): BotRule | undefined {
    const row = q.getRule.get(babyId, ruleKind) as Row | undefined;
    return row ? rowToRule(row) : undefined;
  }

  function upsertRule(
    babyId: string,
    ruleKind: ProactiveRuleKind,
    enabled: boolean,
    config: BotRuleConfig,
  ): BotRule {
    const existing = getRule(babyId, ruleKind);
    const id = existing?.id ?? randomUUID();
    const now = tick();
    q.upsertRule.run(
      id,
      babyId,
      ruleKind,
      enabled ? 1 : 0,
      JSON.stringify(config),
      existing?.lastFiredKey ?? null,
      now,
    );
    return getRule(babyId, ruleKind)!;
  }

  function markRuleFired(
    babyId: string,
    ruleKind: ProactiveRuleKind,
    firedKey: string,
    defaultConfig: BotRuleConfig,
  ) {
    const existing = getRule(babyId, ruleKind);
    const id = existing?.id ?? randomUUID();
    const now = tick();
    q.markRuleFired.run(
      id,
      babyId,
      ruleKind,
      JSON.stringify(existing?.config ?? defaultConfig),
      firedKey,
      now,
    );
  }

  return {
    delivery,
    transaction,
    reset,
    getTurn,
    rememberTurn,
    addMessage,
    setMessageAction,
    updateMessageMeta,
    updateMessageContent,
    getMessage,
    pendingReminders,
    listMessages,
    listMessagePage,
    manageMessages,
    markRead,
    markMessagesRead,
    unreadByBaby,
    createAction,
    getAction,
    updateActionStatus,
    listMemories,
    getMemory,
    insertMemory,
    updateMemory,
    deleteMemory,
    listRules,
    getRule,
    upsertRule,
    markRuleFired,
  };
}

export type BotStore = ReturnType<typeof openBotStore>;
