import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { describeCare, planVaccinationRecord } from "../../src/domain/care-records.ts";
import { localDateTime } from "../../src/domain/date.ts";
import { validateEntry } from "../../src/domain/records.ts";
import type { GrowthEntry, VaccinationRecord } from "../../src/types.ts";
import type { BotStore } from "./store.ts";
import type { BotAction, BotActionKind, BotActionStatus, BotCard, BotDataSnapshot, BotSyncResult } from "./types.ts";

export type BotActionOperation = "confirm" | "cancel" | "undo";

export const BOT_ACTION_TRANSITIONS: Record<
  BotActionOperation,
  { readonly from: BotActionStatus; readonly to: BotActionStatus; readonly invalidMessage: string }
> = {
  confirm: { from: "pending", to: "applied", invalidMessage: "这个操作已经处理过了。" },
  cancel: { from: "pending", to: "cancelled", invalidMessage: "这个操作已经处理过了。" },
  undo: { from: "applied", to: "undone", invalidMessage: "只能撤销已保存的操作。" },
};

export function canTransitionBotAction(status: BotActionStatus, operation: BotActionOperation): boolean {
  return BOT_ACTION_TRANSITIONS[operation].from === status;
}

function actionCardFromEntry(entry: GrowthEntry): BotCard {
  const time = entry.capturedAt.slice(11, 16);
  const label = entry.care ? describeCare(entry.care).replace(/^已记录/, "") : entry.title;
  return {
    kind: entry.care?.kind ?? "note",
    title: `${time} ${label}`.trim(),
    entryId: entry.id,
  };
}

function cardsFromSnapshots(records: RecordSnapshot[]): BotCard[] {
  return records.flatMap((record) =>
    record.kind === "entry" ? [actionCardFromEntry(record.payload)] : [],
  );
}

type RecordSnapshot =
  | { kind: "entry"; payload: GrowthEntry }
  | { kind: "vaccination"; payload: VaccinationRecord };

export type BotPushFn = (
  records: Array<{
    kind: RecordSnapshot["kind"];
    id: string;
    deleted?: boolean;
    payload?: Record<string, unknown> | null;
  }>,
) => BotSyncResult;

export interface BotWriteContext {
  botStore: BotStore;
  loadData: () => BotDataSnapshot;
  pushRecords: BotPushFn;
}

export interface BotActionPlan {
  actionKind: BotActionKind;
  before: RecordSnapshot[];
  after: RecordSnapshot[];
  requireConfirm: boolean;
}

export class BotWriteConflict extends Error {}

export const MAX_CREATE_BATCH = 12;

export function entrySummaryText(entry: GrowthEntry): string {
  const label = entry.care ? describeCare(entry.care).replace(/^已记录/, "") : entry.title;
  const time = entry.capturedAt ? entry.capturedAt.slice(5, 16).replace("T", " ") : "待补时间";
  return `${time} ${label}`.trim();
}

export function planCreateAction(entry: GrowthEntry, requireConfirm: boolean): BotActionPlan {
  return { actionKind: "create", before: [], after: [{ kind: "entry", payload: entry }], requireConfirm };
}

export function planExistingAction(
  entry: GrowthEntry,
  next: GrowthEntry | null,
  vaccinations: readonly VaccinationRecord[],
): BotActionPlan {
  const before: RecordSnapshot[] = [{ kind: "entry", payload: entry }];
  const after: RecordSnapshot[] = next ? [{ kind: "entry", payload: next }] : [];
  const inputId = entry.care?.kind === "vaccination" ? entry.care.inputId : undefined;
  const linked = inputId && vaccinations.find((item) => item.inputId === inputId && item.babyId === entry.babyId);
  if (linked) {
    before.push({ kind: "vaccination", payload: linked });
    if (next) {
      if (next.care?.vaccineCode !== linked.code) {
        throw new BotWriteConflict("请在健康页修改已关联的疫苗品种和剂次。");
      }
      const name = next.care?.vaccineName !== entry.care?.vaccineName
        ? next.care?.vaccineName
        : linked.name;
      after.push({ kind: "vaccination", payload: { ...linked, name, date: next.capturedAt.slice(0, 10) } });
    }
  }
  return { actionKind: next ? "update" : "delete", before, after, requireConfirm: true };
}

function stamp(record: RecordSnapshot, now: Date, id = record.payload.id): RecordSnapshot {
  const meta = { id, updatedAt: now.toISOString(), deviceId: "babytime-bot" };
  if (record.kind === "vaccination") return { kind: record.kind, payload: { ...record.payload, ...meta } };
  const entry = { ...record.payload, ...meta };
  if (entry.care?.kind === "vaccination" && !entry.care.inputId) {
    entry.care = { ...entry.care, inputId: `bot:${id}` };
  }
  return { kind: record.kind, payload: entry };
}

function snapshots(raw: string | null): RecordSnapshot[] {
  if (!raw) return [];
  const value = JSON.parse(raw);
  return Array.isArray(value) ? value as RecordSnapshot[] : [{ kind: "entry", payload: value as GrowthEntry }];
}

const encode = (records: RecordSnapshot[]) => records.length ? JSON.stringify(records) : null;
const key = (record: RecordSnapshot) => `${record.kind}:${record.payload.id}`;
const summarize = (records: RecordSnapshot[]) => records
  .flatMap(record => record.kind === "entry" ? [entrySummaryText(record.payload)] : []).join("；");

function writeSnapshots(
  deps: BotWriteContext,
  data: BotDataSnapshot,
  before: RecordSnapshot[],
  after: RecordSnapshot[],
  legacyUndo = false,
): number {
  const existing = ({ kind, payload }: RecordSnapshot) =>
    (kind === "entry" ? data.entries : data.vaccinations).find((row) => row.id === payload.id);
  const beforeKeys = new Set(before.map(key));
  const afterKeys = new Set(after.map(key));
  for (const record of before) {
    const current = existing(record);
    const matches = legacyUndo && current
      ? isDeepStrictEqual({ ...current, updatedAt: undefined }, { ...record.payload, updatedAt: undefined })
      : isDeepStrictEqual(current, record.payload);
    if (!matches) throw new BotWriteConflict("这条记录已在其他地方修改或删除，请刷新并重新发起操作。");
  }
  if (after.some((record) => !beforeKeys.has(key(record)) && existing(record))) {
    throw new BotWriteConflict("记录已存在，请刷新后重试。");
  }
  const result = deps.pushRecords([
    ...before.filter((record) => !afterKeys.has(key(record)))
      .map(({ kind, payload }) => ({ kind, id: payload.id, deleted: true })),
    ...after.map(({ kind, payload }) => ({ kind, id: payload.id, payload: payload as unknown as Record<string, unknown> })),
  ]);
  if (result.rejected.length) throw new BotWriteConflict("同步服务拒绝了这次写入，请刷新后重试。");
  return result.now;
}

function applyAction(plan: BotActionPlan, deps: BotWriteContext, now: Date) {
  const data = deps.loadData();
  const after = plan.after.map((record) => stamp(record, now));
  if (plan.actionKind === "create") {
    const vaccinations = [...data.vaccinations];
    for (const record of [...after]) {
      if (record.kind !== "entry" || record.payload.care?.kind !== "vaccination") continue;
      const profile = data.profiles.find(({ id }) => id === record.payload.babyId);
      const linked = planVaccinationRecord(record.payload, vaccinations, Boolean(profile?.vaccinePlan?.specialProgram), randomUUID, now);
      if (!linked) continue;
      vaccinations.push(linked);
      after.push(stamp({ kind: "vaccination", payload: linked }, now));
    }
  }
  return { after, syncNow: writeSnapshots(deps, data, plan.before, after) };
}

export function saveBotAction(
  plans: BotActionPlan[],
  context: BotWriteContext & { messageId: string; babyId: string; now: Date },
): { action?: BotAction; syncNow: number | null } {
  const first = plans[0];
  if (!first) return { syncNow: null };
  const plan: BotActionPlan = {
    actionKind: first.actionKind,
    before: plans.flatMap(({ before }) => before),
    after: plans.flatMap(({ after }) => after),
    requireConfirm: plans.some(({ requireConfirm }) => requireConfirm),
  };
  const beforeSummary = summarize(plan.before);
  const afterSummary = summarize(plan.after);
  const applied = plan.requireConfirm ? undefined : applyAction(plan, context, context.now);
  const action = context.botStore.createAction({
    messageId: context.messageId,
    babyId: context.babyId,
    status: plan.requireConfirm ? "pending" : "applied",
    actionKind: plan.actionKind,
    targetId: (plan.after[0] ?? plan.before[0])!.payload.id,
    beforeJson: encode(plan.before),
    afterJson: encode(applied?.after ?? plan.after),
    beforeSummary: beforeSummary || undefined,
    afterSummary: afterSummary || undefined,
    summary: plan.actionKind === "update" ? `修改：${beforeSummary} → ${afterSummary}` :
      plan.actionKind === "delete" ? `删除：${beforeSummary}` : afterSummary,
  });
  return { action, syncNow: applied?.syncNow ?? null };
}

type ActionFailure = { ok: false; status: number; error: string };
type ActionReply = { ok: true; action: BotAction; syncNow: number } | ActionFailure;
const invalidAction = (status: number, error: string): ActionFailure => ({ ok: false, status, error });

function resolveAction(
  actionId: string,
  deps: BotWriteContext & { now?: Date; times?: Record<string, string> },
  operation: "confirm" | "undo",
): ActionReply {
  try {
    return deps.botStore.transaction(() => {
      const action = deps.botStore.getAction(actionId);
      if (!action) return invalidAction(404, "找不到这个操作。");
      if (!deps.loadData().profiles.some(profile => profile.id === action.babyId)) {
        return invalidAction(409, "宝宝档案已变化，请同步后重新选择。");
      }
      if (deps.botStore.getMessage(action.messageId)?.deletedMs != null) return invalidAction(409, "这条消息已删除，不能再处理关联操作。");
      const transition = BOT_ACTION_TRANSITIONS[operation];
      if (!canTransitionBotAction(action.status, operation)) {
        return invalidAction(409, transition.invalidMessage);
      }
      const confirming = operation === "confirm";
      const now = deps.now ?? new Date();
      const before = snapshots(action.beforeJson);
      const after = snapshots(action.afterJson);
      if ((action.actionKind !== "delete" && !after.length) || (action.actionKind !== "create" && !before.length)) {
        return invalidAction(400, "操作快照不完整。");
      }
      if (confirming) {
        const times = deps.times ?? {};
        if (Object.keys(times).length !== (action.timePrompts?.length ?? 0)) {
          return invalidAction(400, "请逐条填写待补的发生时间。");
        }
        for (const record of after) {
          if (record.kind !== "entry" || record.payload.capturedAt !== "") continue;
          const time = times[record.payload.id];
          if (!time || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(time) ||
              localDateTime(new Date(time)) !== time || time > localDateTime(now)) {
            return invalidAction(400, "请填写有效的发生时间，不能晚于现在。");
          }
          record.payload.capturedAt = time;
          const error = validateEntry(record.payload);
          if (error) return invalidAction(400, error);
        }
        const applied = applyAction({ actionKind: action.actionKind, before, after, requireConfirm: false }, deps, now);
        const updated = deps.botStore.updateActionStatus(actionId, transition.to, {
          beforeJson: encode(before), afterJson: encode(applied.after),
          correctedSummary: action.timePrompts ? summarize(applied.after) : undefined,
        })!;
        const cards = cardsFromSnapshots(applied.after);
        const confirmedContent =
          action.actionKind === "delete"
            ? "已删除这条记录。"
            : action.actionKind === "update"
              ? "已修改"
              : cards.length > 1
                ? `已记下 ${cards.length} 条`
                : "已记下";
        deps.botStore.updateMessageContent(action.messageId, confirmedContent, cards);
        return { ok: true, action: updated, syncNow: applied.syncNow };
      }
      const afterKeys = new Set(after.map(key));
      const sharedInputId =
        before.some((r) => r.kind === "vaccination") && !afterKeys.size
          ? (before.find((r) => r.kind === "vaccination") as { kind: "vaccination"; payload: VaccinationRecord } | undefined)
              ?.payload.inputId ?? `bot:${randomUUID()}`
          : undefined;
      const restored = before.map((record) => {
        const nextId = afterKeys.has(key(record)) ? record.payload.id : randomUUID();
        if (!sharedInputId) return stamp(record, now, nextId);
        if (record.kind === "vaccination") {
          return stamp({ kind: "vaccination", payload: { ...record.payload, inputId: sharedInputId } }, now, nextId);
        }
        if (record.payload.care?.kind === "vaccination") {
          return stamp(
            { kind: "entry", payload: { ...record.payload, care: { ...record.payload.care, inputId: sharedInputId } } },
            now,
            nextId,
          );
        }
        return stamp(record, now, nextId);
      });
      const legacy = Boolean(action.afterJson && !action.afterJson.startsWith("["));
      const syncNow = writeSnapshots(deps, deps.loadData(), after, restored, legacy);
      const updated = deps.botStore.updateActionStatus(actionId, transition.to)!;
      const restoredCards = action.actionKind === "create" ? [] : cardsFromSnapshots(restored);
      const undoneContent =
        action.actionKind === "update"
          ? "已撤销这次修改。"
          : action.actionKind === "delete"
            ? "已撤销这次删除，记录已恢复。"
            : "已撤销，没有保存。";
      deps.botStore.updateMessageContent(action.messageId, undoneContent, restoredCards);
      return { ok: true, action: updated, syncNow };
    });
  } catch (error) {
    if (error instanceof BotWriteConflict) return invalidAction(409, error.message);
    throw error;
  }
}

export function confirmBotAction(actionId: string, deps: BotWriteContext & { now?: Date; times?: Record<string, string> }): ActionReply {
  return resolveAction(actionId, deps, "confirm");
}

export function undoBotAction(actionId: string, deps: BotWriteContext & { now?: Date }): ActionReply {
  return resolveAction(actionId, deps, "undo");
}

export function cancelBotAction(
  actionId: string,
  botStore: BotStore,
): { ok: true; action: BotAction } | ActionFailure {
  return botStore.transaction(() => {
    const action = botStore.getAction(actionId);
    if (!action) return invalidAction(404, "找不到这个操作。");
    if (botStore.getMessage(action.messageId)?.deletedMs != null) return invalidAction(409, "这条消息已删除，不能再处理关联操作。");
    const transition = BOT_ACTION_TRANSITIONS.cancel;
    if (!canTransitionBotAction(action.status, "cancel")) {
      return invalidAction(409, transition.invalidMessage);
    }
    const updated = botStore.updateActionStatus(actionId, transition.to)!;
    const cancelledContent =
      action.actionKind === "update"
        ? "已取消，没有修改。"
        : action.actionKind === "delete"
          ? "已取消，没有删除。"
          : "已取消，没有保存。";
    botStore.updateMessageContent(action.messageId, cancelledContent, []);
    return { ok: true, action: updated };
  });
}
