import { buildCareReport, careReportText, type CareReport } from "../../src/domain/care-report.ts";
import { localDate } from "../../src/domain/date.ts";
import { milkFeeds, nextFeedingReference } from "../../src/domain/feeding.ts";
import { buildHandoffSummary } from "../../src/domain/handoff.ts";
import { healthCheckTasks } from "../../src/domain/health-checks.ts";
import { deriveSleepSegments, formatMinutes, ongoingSleep } from "../../src/domain/sleep.ts";
import { addDays, defaultVaccinePlan, vaccineTasks } from "../../src/domain/vaccines.ts";
import { summarizeObservation } from "../../src/domain/observation-review.ts";
import type { ObservationCandidate } from "../../src/domain/observations.ts";
import type { BabyProfile, GrowthEntry, VaccinationRecord } from "../../src/types.ts";
import type { BotChannelAdapter, ProactiveNotice } from "./channel.ts";
import type { BotStore } from "./store.ts";
import type {
  BotCard,
  BotDataSnapshot,
  BotMessage,
  BotRule,
  BotRuleConfig,
  ProactiveRuleKind,
} from "./types.ts";

export interface ProactiveRuleDefinition {
  ruleKind: ProactiveRuleKind;
  label: string;
  description: string;
  defaultEnabled: boolean;
  defaultConfig: BotRuleConfig;
}

export const DEFAULT_QUIET_START = "22:00";
export const DEFAULT_QUIET_END = "07:00";
export const OBSERVATION_DIGEST_COOLDOWN_MS = 60 * 60_000;

function parseObservationDigestState(lastFiredKey: string | null): { ids: Set<string>; idKey: string; sentAt: number | null } | null {
  if (!lastFiredKey?.startsWith("observation_digest:")) return null;
  const raw = lastFiredKey.slice("observation_digest:".length);
  const atIndex = raw.lastIndexOf("@");
  const idKey = atIndex >= 0 ? raw.slice(0, atIndex) : raw;
  const sentAtRaw = atIndex >= 0 ? Number(raw.slice(atIndex + 1)) : NaN;
  return {
    ids: new Set(idKey.split(",").filter(Boolean)),
    idKey,
    sentAt: Number.isFinite(sentAtRaw) ? sentAtRaw : null,
  };
}

export const PROACTIVE_RULE_DEFINITIONS: readonly ProactiveRuleDefinition[] = [
  {
    ruleKind: "daily_digest",
    label: "每日照护日报",
    description: "每晚固定时间汇总当天喂奶、睡眠、尿布与体温概况",
    defaultEnabled: true,
    defaultConfig: { hour: 21, minute: 0, quietStart: DEFAULT_QUIET_START, quietEnd: DEFAULT_QUIET_END },
  },
  {
    ruleKind: "weekly_digest",
    label: "每周照护周报",
    description: "每周一汇总上一自然周的照护记录，可保存和分享卡片",
    defaultEnabled: true,
    defaultConfig: { hour: 9, minute: 0, quietStart: DEFAULT_QUIET_START, quietEnd: DEFAULT_QUIET_END },
  },
  {
    ruleKind: "monthly_digest",
    label: "每月照护月报",
    description: "每月 1 日汇总上一自然月的照护记录，可保存和分享卡片",
    defaultEnabled: true,
    defaultConfig: { hour: 9, minute: 0, quietStart: DEFAULT_QUIET_START, quietEnd: DEFAULT_QUIET_END },
  },
  {
    ruleKind: "handoff_summary",
    label: "每日交接班摘要",
    description: "固定时间推送便于发给家人/阿姨看的今日交接摘要",
    defaultEnabled: true,
    defaultConfig: { hour: 18, minute: 0, quietStart: DEFAULT_QUIET_START, quietEnd: DEFAULT_QUIET_END },
  },
  {
    ruleKind: "health_reminder",
    label: "疫苗与儿保提醒",
    description: "每天上午检查 7 天内到期或已过期的接种与儿保节点",
    defaultEnabled: true,
    defaultConfig: { hour: 9, minute: 0, quietStart: DEFAULT_QUIET_START, quietEnd: DEFAULT_QUIET_END },
  },
  {
    ruleKind: "ongoing_sleep_guard",
    label: "长睡眠未结束提醒",
    description: "进行中睡眠超过设定时长时提示核对是否忘了点醒来",
    defaultEnabled: true,
    defaultConfig: { thresholdMinutes: 180, quietStart: DEFAULT_QUIET_START, quietEnd: DEFAULT_QUIET_END },
  },
  {
    ruleKind: "feeding_window_hint",
    label: "喂奶参考窗口提醒",
    description: "距上次喂奶超过近期中位数间隔加偏移时长时轻提示",
    defaultEnabled: false,
    defaultConfig: { offsetMinutes: 30, quietStart: DEFAULT_QUIET_START, quietEnd: DEFAULT_QUIET_END },
  },
  {
    ruleKind: "observation_digest",
    label: "待核对设备观察汇总",
    description: "设备上报哭声超过延迟时长仍未处理时，自动归入家庭待办；夜间免打扰时段静默积累，次日免打扰结束后合并提醒",
    defaultEnabled: true,
    defaultConfig: { delayMinutes: 20, quietStart: DEFAULT_QUIET_START, quietEnd: DEFAULT_QUIET_END },
  },
];

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function clampRuleInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function normalizeTimeString(value: unknown, fallback: string): string {
  return typeof value === "string" && HHMM_RE.test(value) ? value : fallback;
}

export function normalizeRuleConfig(
  ruleKind: ProactiveRuleKind,
  raw: Record<string, unknown>,
): BotRuleConfig {
  const def = PROACTIVE_RULE_DEFINITIONS.find((item) => item.ruleKind === ruleKind);
  const defaults = def?.defaultConfig ?? {};
  const config: BotRuleConfig = {
    quietStart: normalizeTimeString(raw.quietStart, defaults.quietStart ?? DEFAULT_QUIET_START),
    quietEnd: normalizeTimeString(raw.quietEnd, defaults.quietEnd ?? DEFAULT_QUIET_END),
  };
  if (defaults.hour !== undefined) {
    config.hour = clampRuleInt(raw.hour, 0, 23, defaults.hour);
  }
  if (defaults.minute !== undefined) {
    config.minute = clampRuleInt(raw.minute, 0, 59, defaults.minute);
  }
  if (defaults.thresholdMinutes !== undefined) {
    config.thresholdMinutes = clampRuleInt(raw.thresholdMinutes, 30, 720, defaults.thresholdMinutes);
  }
  if (defaults.offsetMinutes !== undefined) {
    config.offsetMinutes = clampRuleInt(raw.offsetMinutes, 5, 240, defaults.offsetMinutes);
  }
  if (defaults.delayMinutes !== undefined) {
    config.delayMinutes = clampRuleInt(raw.delayMinutes, 5, 240, defaults.delayMinutes);
  }
  return config;
}

function parseMinutes(hhmm: string | undefined, fallback: number): number {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm ?? "");
  if (!match) return fallback;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) return fallback;
  return h * 60 + m;
}

export function isQuietHours(
  now: Date,
  quietStart = DEFAULT_QUIET_START,
  quietEnd = DEFAULT_QUIET_END,
): boolean {
  const current = now.getHours() * 60 + now.getMinutes();
  const start = parseMinutes(quietStart, 22 * 60);
  const end = parseMinutes(quietEnd, 7 * 60);
  if (start === end) return false;
  if (start < end) return current >= start && current < end;
  return current >= start || current < end;
}

export function mergedRulesForBaby(botStore: BotStore, babyId: string): BotRule[] {
  const existing = new Map(botStore.listRules(babyId).map((r) => [r.ruleKind, r]));
  return PROACTIVE_RULE_DEFINITIONS.map((def) => {
    const saved = existing.get(def.ruleKind);
    return (
      saved ?? {
        id: `${babyId}:${def.ruleKind}`,
        babyId,
        ruleKind: def.ruleKind,
        enabled: def.defaultEnabled,
        config: { ...def.defaultConfig },
        lastFiredKey: null,
        updatedMs: 0,
      }
    );
  });
}

function reachedScheduledTime(now: Date, hour = 9, minute = 0): boolean {
  return now.getHours() * 60 + now.getMinutes() >= hour * 60 + minute;
}

function evaluateRule(options: {
  rule: BotRule;
  profile: BabyProfile;
  entries: GrowthEntry[];
  vaccinations: VaccinationRecord[];
  observations?: ObservationCandidate[];
  now: Date;
  force?: boolean;
}): { firedKey: string; text: string; cards: BotCard[]; report?: CareReport } | null {
  const { rule, profile, entries, vaccinations, observations, now, force } = options;
  const today = localDate(now);
  const name = profile.name || "宝宝";

  if (rule.ruleKind === "daily_digest") {
    const scheduledReached = reachedScheduledTime(now, rule.config.hour ?? 21, rule.config.minute ?? 0);
    const firedKey = !scheduledReached && force ? `manual:daily_digest:${today}` : `daily_digest:${today}`;
    if (rule.lastFiredKey === firedKey) return null;
    if (!force && !scheduledReached) {
      return null;
    }
    const report = buildCareReport(entries, { period: "day", babyName: name, now });
    if (!report.recordedDays) return null;
    return {
      firedKey,
      text: careReportText(report),
      cards: report.metrics.map((metric) => ({ kind: "stat", title: metric.label, detail: metric.value })),
      report,
    };
  }

  if (rule.ruleKind === "weekly_digest" || rule.ruleKind === "monthly_digest") {
    const period = rule.ruleKind === "weekly_digest" ? "week" : "month";
    const report = buildCareReport(entries, { period, offset: -1, babyName: name, now });
    const scheduled = new Date(`${report.to}T12:00`);
    scheduled.setDate(scheduled.getDate() + 1);
    scheduled.setHours(rule.config.hour ?? 9, rule.config.minute ?? 0, 0, 0);
    if (!force && now.getTime() < scheduled.getTime()) return null;
    const firedKey = `${rule.ruleKind}:${report.from}:${report.to}`;
    if (rule.lastFiredKey === firedKey || !report.recordedDays) return null;
    return {
      firedKey,
      text: careReportText(report),
      cards: report.metrics.map((metric) => ({ kind: "stat", title: metric.label, detail: metric.value })),
      report,
    };
  }

  if (rule.ruleKind === "handoff_summary") {
    const scheduledReached = reachedScheduledTime(now, rule.config.hour ?? 18, rule.config.minute ?? 0);
    const firedKey = !scheduledReached && force ? `manual:handoff_summary:${today}` : `handoff_summary:${today}`;
    if (rule.lastFiredKey === firedKey) return null;
    if (!force && !scheduledReached) {
      return null;
    }
    const summary = buildHandoffSummary(entries, { name, today, now });
    if (!summary) return null;
    return {
      firedKey,
      text: `今日交接摘要已准备好：\n${summary}`,
      cards: [],
    };
  }

  if (rule.ruleKind === "health_reminder") {
    const scheduledReached = reachedScheduledTime(now, rule.config.hour ?? 9, rule.config.minute ?? 0);
    const firedKey = !scheduledReached && force ? `manual:health_reminder:${today}` : `health_reminder:${today}`;
    if (rule.lastFiredKey === firedKey) return null;
    if (!force && !scheduledReached) {
      return null;
    }
    if (!profile.birthDate) return null;
    const soonCutoff = addDays(today, 7);
    const plan = profile.vaccinePlan ?? defaultVaccinePlan();
    const vDue = vaccineTasks(profile, plan, vaccinations, today).filter(
      (t) => t.status === "overdue" || (t.status === "due-soon" && t.dueDate <= soonCutoff),
    );
    const hDue = healthCheckTasks(profile, profile.healthChecks ?? {}, today).filter(
      (t) => t.status === "overdue" || (t.status === "due-soon" && t.dueDate && t.dueDate <= soonCutoff),
    );
    if (!vDue.length && !hDue.length) return null;
    const cards: BotCard[] = [
      ...vDue.slice(0, 4).map((t) => ({
        kind: "health" as const,
        title: `${t.name} 第 ${t.dose} 剂`,
        detail: t.status === "overdue" ? `参考日期 ${t.dueDate}（已过）` : `参考日期 ${t.dueDate}`,
      })),
      ...hDue.slice(0, 4).map((t) => ({
        kind: "health" as const,
        title: t.node.label,
        detail: t.status === "overdue" ? `参考日期 ${t.dueDate}（已过）` : `参考日期 ${t.dueDate}`,
      })),
    ];
    return {
      firedKey,
      text: `${name}近期有 ${vDue.length} 项疫苗和 ${hDue.length} 项儿保体检临近或已过参考日期，具体以医生和接种门诊为准。`,
      cards,
    };
  }

  if (rule.ruleKind === "ongoing_sleep_guard") {
    const sleeping = ongoingSleep(entries, now);
    if (!sleeping) return null;
    const firedKey = `ongoing_sleep_guard:${sleeping.id}`;
    if (rule.lastFiredKey === firedKey) return null;
    const elapsed = Math.floor((now.getTime() - Date.parse(sleeping.capturedAt)) / 60_000);
    const threshold = rule.config.thresholdMinutes ?? 180;
    if (elapsed < threshold) return null;
    return {
      firedKey,
      text: `${name}从 ${sleeping.capturedAt.slice(11, 16)} 开始的睡眠已经记录 ${formatMinutes(elapsed)} 还没结束，如果已经醒来可以点一下「醒来」补齐时长。`,
      cards: [{ kind: "sleep", title: `${sleeping.capturedAt.slice(11, 16)} 睡着了 · 已过 ${formatMinutes(elapsed)}`, entryId: sleeping.id }],
    };
  }

  if (rule.ruleKind === "feeding_window_hint") {
    const ref = nextFeedingReference(entries, now);
    if (!ref || !ref.passed) return null;
    const lastFeed = milkFeeds(entries, now).at(-1);
    const lastFeedMs = lastFeed ? Date.parse(lastFeed.capturedAt) : NaN;
    if (!lastFeed || !Number.isFinite(lastFeedMs) || now.getTime() - lastFeedMs > 24 * 60 * 60_000) return null;
    const firedKey = `feeding_window_hint:${lastFeed.capturedAt}`;
    if (rule.lastFiredKey === firedKey) return null;
    const [hh, mm] = ref.time.split(":").map(Number);
    const refDate = new Date(now);
    refDate.setHours(hh!, mm!, 0, 0);
    if (refDate.getTime() > now.getTime()) {
      refDate.setDate(refDate.getDate() - 1);
    }
    const offset = rule.config.offsetMinutes ?? 30;
    if (now.getTime() - refDate.getTime() < offset * 60_000) return null;
    return {
      firedKey,
      text: `参考提示：按近期喂奶间隔估算的下一次参考时间是 ${ref.time}，现在已经过了 ${offset} 分钟（仅作参考，请按宝宝实际饥饿信号喂养）。`,
      cards: [{ kind: "feeding", title: `上次喂奶 ${lastFeed.capturedAt.slice(11, 16)}`, entryId: lastFeed.id }],
    };
  }

  if (rule.ruleKind === "observation_digest") {
    if (!observations?.length) return null;
    const delayMs = (rule.config.delayMinutes ?? 20) * 60_000;
    const due = observations
      .filter((item) => item.status === "pending" && item.evidence.length > 0)
      .map((item) => ({ item, summary: summarizeObservation(item)! }))
      .filter(({ summary }) => {
        if (!summary) return false;
        if (force) return true;
        return Number.isFinite(summary.lastReceivedMs) && now.getTime() - summary.lastReceivedMs >= delayMs;
      })
      .sort((left, right) => left.summary.startMs - right.summary.startMs);
    if (!due.length) return null;
    const idKey = due.map(({ item }) => item.id).sort().join(",");
    const prev = parseObservationDigestState(rule.lastFiredKey);
    if (!force && prev) {
      const hasNew = due.some(({ item }) => !prev.ids.has(item.id));
      if (!hasNew || prev.idKey === idKey) return null;
      if (prev.sentAt !== null && now.getTime() - prev.sentAt < OBSERVATION_DIGEST_COOLDOWN_MS) return null;
    }
    const firedKey = `observation_digest:${idKey}@${now.getTime()}`;
    const summaryText = due
      .slice(0, 5)
      .map(({ summary }) => summary.summaryText)
      .join("、");
    const extra = due.length > 5 ? `等共 ${due.length} 段` : "";
    return {
      firedKey,
      text: `${name}有 ${due.length} 段设备观察待核对：${summaryText}${extra}。打开「今天 → 设备观察」可一键标为醒来、喂奶、换尿布、哭闹备注或关联已有手记。`,
      cards: due.slice(0, 5).map(({ item, summary }) => ({
        kind: "note",
        title: `${summary.label} · ${summary.sound === "cry" ? "疑似哭声" : "环境声响"}`,
        detail: `${summary.detailText}${item.room ? ` · ${item.room}` : ""}`,
      })),
    };
  }

  return null;
}

const activeProactiveRuns = new WeakMap<BotStore, Promise<unknown>>();

export async function runProactiveTick(
  deps: {
    botStore: BotStore;
    loadData: () => BotDataSnapshot;
    pendingObservations?: (babyId: string) => ObservationCandidate[];
    channels?: BotChannelAdapter[];
  },
  now = new Date(),
  options: { babyId?: string; force?: boolean; ignoreQuietHours?: boolean } = {},
): Promise<BotMessage[]> {
  const previous = activeProactiveRuns.get(deps.botStore) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => executeProactiveTick(deps, now, options));
  activeProactiveRuns.set(deps.botStore, current);
  return current;
}

async function executeProactiveTick(
  deps: {
    botStore: BotStore;
    loadData: () => BotDataSnapshot;
    pendingObservations?: (babyId: string) => ObservationCandidate[];
    channels?: BotChannelAdapter[];
  },
  now: Date,
  options: { babyId?: string; force?: boolean; ignoreQuietHours?: boolean },
): Promise<BotMessage[]> {
  const data = deps.loadData();
  const defaultId = data.profiles[0]?.id;
  const profiles = options.babyId
    ? data.profiles.filter((p) => p.id === options.babyId)
    : data.profiles;
  const created: BotMessage[] = [];

  for (const profile of profiles) {
    const babyId = profile.id;
    if (!babyId) continue;
    const includeUnscoped = babyId === defaultId;
    const entries = data.entries.filter((e) => e.babyId === babyId || (includeUnscoped && !e.babyId));
    const vaccinations = data.vaccinations.filter((v) => v.babyId === babyId || (includeUnscoped && !v.babyId));
    const observations = deps.pendingObservations
      ? deps.pendingObservations(babyId).filter((item) => item.babyId === babyId || (includeUnscoped && item.babyId === null))
      : undefined;
    const rules = mergedRulesForBaby(deps.botStore, babyId);

    for (const rule of rules) {
      if (!rule.enabled) continue;
      if (
        !options.ignoreQuietHours &&
        isQuietHours(now, rule.config.quietStart, rule.config.quietEnd)
      ) {
        continue;
      }
      const outcome = evaluateRule({
        rule,
        profile,
        entries,
        vaccinations,
        observations,
        now,
        force: options.force,
      });
      if (!outcome) continue;

      const msg = deps.botStore.transaction(() => {
        const latest = deps.botStore.getRule(babyId, rule.ruleKind);
        if (latest && !latest.enabled) return null;
        if (latest?.lastFiredKey === outcome.firedKey) return null;
        const inserted = deps.botStore.addMessage({
          babyId,
          role: "assistant",
          content: outcome.text,
          cards: outcome.cards,
          source: "proactive",
          meta: { ruleKind: rule.ruleKind, local: true, usedAi: false, ...(outcome.report ? { report: outcome.report } : {}) },
          read: false,
        });
        deps.botStore.markRuleFired(babyId, rule.ruleKind, outcome.firedKey, rule.config);
        if (!isQuietHours(now, rule.config.quietStart, rule.config.quietEnd)) {
          const expires = new Date(now.getTime() + 30 * 60_000);
          const start = parseMinutes(rule.config.quietStart, 22 * 60);
          const quiet = new Date(now);
          quiet.setHours(Math.floor(start / 60), start % 60, 0, 0);
          if (quiet <= now) quiet.setDate(quiet.getDate() + 1);
          deps.botStore.delivery.enqueue(inserted.id, babyId, Math.min(expires.getTime(), quiet.getTime()));
        }
        return inserted;
      });
      if (!msg) continue;
      created.push(msg);

      if (deps.channels?.length) {
        const notice: ProactiveNotice = { babyId, ruleKind: rule.ruleKind, message: msg };
        const deliveries = await Promise.allSettled(
          deps.channels.map((ch) => ch.sendProactive(babyId, notice)),
        );
        for (const delivery of deliveries) {
          if (delivery.status === "rejected") {
            console.error(delivery.reason instanceof Error ? delivery.reason.message : delivery.reason);
          }
        }
      }
    }
  }
  return created;
}
