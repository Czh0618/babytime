import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ChatTool, ToolOutcome } from "../../src/domain/agent.ts";
import { ageOn } from "../../src/domain/age.ts";
import { buildStatsDigest, DIAPER_STATES } from "../../src/domain/ai.ts";
import { describeCare } from "../../src/domain/care-records.ts";
import { writeDecision } from "../../src/domain/care-intent.ts";
import {
  BREAST_SIDES,
  CARE_LABELS,
  FEEDING_METHODS,
  SLEEP_KINDS,
  TEMPERATURE_SITES,
  type CareKind,
  type CareObservation,
} from "../../src/domain/care-types.ts";
import { localDate, localDateTime } from "../../src/domain/date.ts";
import { growthSeries, latestMeasurement, bmiFrom } from "../../src/domain/growth.ts";
import { percentileBand } from "../../src/domain/growth-percentiles.ts";
import { buildHandoffSummary } from "../../src/domain/handoff.ts";
import { healthCheckTasks } from "../../src/domain/health-checks.ts";
import { validateEntry } from "../../src/domain/records.ts";
import { deriveSleepSegments, ongoingSleep } from "../../src/domain/sleep.ts";
import { aggregateByDay, nightSummary } from "../../src/domain/stats.ts";
import { defaultVaccinePlan, vaccineTasks } from "../../src/domain/vaccines.ts";
import { parseVoiceTranscript } from "../../src/domain/voice-parser.ts";
import type { BabyProfile, GrowthEntry, VaccinationRecord } from "../../src/types.ts";
import {
  BotWriteConflict,
  entrySummaryText,
  MAX_CREATE_BATCH,
  planCreateAction,
  planExistingAction,
  type BotActionPlan,
} from "./actions.ts";
import { normalizeMemoryInput, saveMemoryEntry } from "./memory.ts";
import type { BotStore } from "./store.ts";
import type { BotMemorySummary } from "./types.ts";

export interface BotRef {
  entry: GrowthEntry;
  summary?: string;
}

export interface BotToolContext {
  babyId: string;
  originalText: string;
  profile?: BabyProfile;
  entries: GrowthEntry[];
  vaccinations: VaccinationRecord[];
  now: Date;
  refs: Map<string, BotRef>;
  plans: BotActionPlan[];
  memoryWrites: Array<(sourceMsgId: string) => void>;
  savedMemories: BotMemorySummary[];
  botStore: BotStore;
}

const ALL_CARE_KINDS: readonly CareKind[] = [
  "feeding",
  "sleep",
  "diaper",
  "note",
  "temperature",
  "medicine",
  "vaccination",
  "measurement",
];

const HIGH_SENSITIVE_KINDS = new Set<CareKind>(["temperature", "medicine", "vaccination", "measurement"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const MAX_SPAN_DAYS = 31;
const MAX_LIMIT = 50;
const MAX_RESULT_CHARS = 4000;

const ALL_SAFE_FIELDS = [
  "amountMl",
  "durationMinutes",
  "feedingMethod",
  "breastSide",
  "leftMinutes",
  "rightMinutes",
  "feedingMinutes",
  "food",
  "reaction",
  "sleepState",
  "sleepKind",
  "diaper",
  "temperatureC",
  "site",
  "medicineName",
  "dose",
  "vaccineCode",
  "vaccineName",
  "weightKg",
  "heightCm",
  "headCm",
] as const satisfies ReadonlyArray<keyof CareObservation>;

const EDITABLE_FIELDS: Record<
  CareKind,
  Partial<Record<keyof CareObservation, "number" | "string" | readonly string[]>>
> = {
  feeding: {
    amountMl: "number",
    feedingMinutes: "number",
    leftMinutes: "number",
    rightMinutes: "number",
    feedingMethod: FEEDING_METHODS,
    breastSide: BREAST_SIDES,
    food: "string",
    reaction: "string",
  },
  sleep: {
    durationMinutes: "number",
    sleepState: ["asleep", "awake", "duration"],
    sleepKind: SLEEP_KINDS,
  },
  diaper: {
    diaper: DIAPER_STATES,
  },
  note: {},
  temperature: {
    temperatureC: "number",
    site: TEMPERATURE_SITES,
  },
  medicine: {
    medicineName: "string",
    dose: "string",
  },
  vaccination: {
    vaccineCode: "string",
    vaccineName: "string",
  },
  measurement: {
    weightKg: "number",
    heightCm: "number",
    headCm: "number",
  },
};

export const BOT_TOOLS: ChatTool[] = [
  {
    type: "function",
    function: {
      name: "query_records",
      description:
        "按类型查逐条照护记录，返回时间和详细字段及 ref。支持 feeding、sleep、diaper、note、temperature、medicine、vaccination、measurement；不传 kind 查全部照护记录；不传 from 时返回 to 之前最近的 limit 条。",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...ALL_CARE_KINDS] },
          from: { type: "string", description: "YYYY-MM-DD" },
          to: { type: "string", description: "YYYY-MM-DD" },
          keyword: { type: "string", description: "按标题、备注、食物或药名过滤" },
          order: { type: "string", enum: ["asc", "desc"] },
          limit: { type: "integer" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "daily_stats",
      description: "查看最近若干天（最多 30 天）按天汇总的喂奶次数、奶量、睡眠小时、尿布次数与夜间统计。",
      parameters: {
        type: "object",
        properties: { days: { type: "integer" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_health_schedule",
      description: "查询当前宝宝的疫苗接种计划与儿保体检日程（已完成、30天内到期、已过期）。",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_growth_overview",
      description: "查询最近一次体重、身高、头围、BMI 测量及 WS/T 423-2022 百分位区间描述。",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_today_handoff",
      description: "生成今天的照护交接摘要文字。",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "create_care_record",
      description:
        "记录一条新的照护或成长事件。普通照护且时间明确时可直接保存（附撤销）；体温/用药/接种或时间含糊时先生成待确认草稿。",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...ALL_CARE_KINDS] },
          at: { type: "string", description: "YYYY-MM-DDTHH:mm，省略则用当前时间" },
          needsTimeConfirmation: { type: "boolean" },
          title: { type: "string" },
          note: { type: "string" },
          sourceText: { type: "string" },
          fields: {
            type: "object",
            description: "该类型对应的数值或枚举字段（如 amountMl, feedingMethod, durationMinutes, sleepState, diaper, temperatureC, site, medicineName, dose, weightKg, heightCm, headCm 等）",
          },
        },
        required: ["kind"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_care_record",
      description: "根据 query_records 返回的 ref 提出修改草稿，家长确认后才保存。",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string" },
          fields: { type: "object" },
        },
        required: ["ref", "fields"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_care_record",
      description: "根据 query_records 返回的 ref 提出删除确认，家长确认后才删除。",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string" },
        },
        required: ["ref"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_memory",
      description: "记住宝宝的稳定照护偏好、辅食/过敏情况、作息规律或家庭分工，供后续对话使用。",
      parameters: {
        type: "object",
        properties: {
          category: { type: "string", enum: ["preference", "allergy_food", "routine", "family"] },
          scope: { type: "string", enum: ["baby", "family"] },
          content: { type: "string" },
        },
        required: ["category", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_memory",
      description: "根据记忆 id 删除一条不再适用的长期记忆。",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
        },
        required: ["id"],
      },
    },
  },
];

function fail(message: string): ToolOutcome {
  return {
    result: JSON.stringify({ error: message }),
    summary: "",
    failed: true,
  };
}

function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T12:00`);
  value.setDate(value.getDate() + days);
  return localDate(value);
}

function clampInt(value: unknown, fallback: number, max: number): number {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number >= 1 ? Math.min(number, max) : fallback;
}

interface QueryRow {
  at: string;
  entry: GrowthEntry;
  fields: Record<string, unknown>;
  summary?: string;
}

function sleepRows(entries: GrowthEntry[], now: Date, includeKind = false): QueryRow[] {
  const sleeping = ongoingSleep(entries, now);
  const byStart = new Map(
    entries.filter((entry) => entry.care?.kind === "sleep").map((entry) => [entry.capturedAt, entry]),
  );
  return deriveSleepSegments(entries).flatMap((segment): QueryRow[] => {
    const entry = byStart.get(segment.start);
    if (!entry) return [];
    const prefix = includeKind ? { kind: "sleep" } : {};
    if (!segment.ongoing) {
      const minutes = Math.round(segment.minutes!);
      return [
        {
          at: segment.start,
          entry,
          fields: { ...prefix, end: segment.end!.slice(0, 16), minutes, sleepKind: segment.kind },
          summary: `睡到 ${segment.end!.slice(11, 16)} · ${minutes} 分钟`,
        },
      ];
    }
    if (sleeping?.capturedAt !== segment.start) return [];
    const elapsedMinutes = Math.floor((now.getTime() - Date.parse(segment.start)) / 60_000);
    return [
      {
        at: segment.start,
        entry,
        fields: { ...prefix, ongoing: true, elapsedMinutes, sleepKind: segment.kind },
        summary: `还在睡 · 已睡 ${elapsedMinutes} 分钟`,
      },
    ];
  });
}

function nonSleepRows(entries: GrowthEntry[], kind?: CareKind): QueryRow[] {
  return entries
    .filter(
      (entry) =>
        entry.care &&
        entry.care.kind !== "sleep" &&
        (!kind || entry.care.kind === kind) &&
        entry.capturedAt,
    )
    .map((entry) => {
      const fields: Record<string, unknown> = { kind: entry.care!.kind };
      for (const field of ALL_SAFE_FIELDS) {
        const value = entry.care![field];
        if (typeof value === "number" || typeof value === "string") fields[field] = value;
      }
      if (entry.title) fields.title = entry.title;
      if (entry.note) fields.note = entry.note;
      return { at: entry.capturedAt, entry, fields, summary: undefined as string | undefined };
    });
}

function queryBotRecords(args: Record<string, unknown>, context: BotToolContext): ToolOutcome {
  const rawKind = args.kind;
  const kind = typeof rawKind === "string" && ALL_CARE_KINDS.includes(rawKind as CareKind)
    ? (rawKind as CareKind)
    : undefined;
  if (rawKind !== undefined && !kind) {
    return fail(`kind 必须是 ${ALL_CARE_KINDS.join("、")} 之一。`);
  }
  if (args.to !== undefined && args.to !== "" && (typeof args.to !== "string" || !DATE_RE.test(args.to) || Number.isNaN(Date.parse(args.to)))) {
    return fail("to 日期格式需要写成 YYYY-MM-DD。");
  }
  if (args.from !== undefined && args.from !== "" && (typeof args.from !== "string" || !DATE_RE.test(args.from) || Number.isNaN(Date.parse(args.from)))) {
    return fail("from 日期格式需要写成 YYYY-MM-DD。");
  }
  const today = localDate(context.now);
  const to = typeof args.to === "string" && DATE_RE.test(args.to) ? args.to : today;
  let from = typeof args.from === "string" && DATE_RE.test(args.from) ? args.from : undefined;
  if (from && from > to) return fail("from 不能晚于 to。");
  const earliest = shiftDate(to, -MAX_SPAN_DAYS);
  const clampedFrom = Boolean(from && from < earliest);
  if (clampedFrom) from = earliest;
  const keyword = typeof args.keyword === "string" ? args.keyword.trim().toLowerCase() : "";

  const rowsRaw =
    kind === "sleep"
      ? sleepRows(context.entries, context.now, false)
      : !kind
        ? [...sleepRows(context.entries, context.now, true), ...nonSleepRows(context.entries)]
        : nonSleepRows(context.entries, kind);

  const matched = rowsRaw
    .filter((row) => {
      const day = row.at.slice(0, 10);
      if (day > to || (from && day < from)) return false;
      if (!keyword) return true;
      const hay = `${row.entry.title} ${row.entry.note} ${JSON.stringify(row.fields)}`.toLowerCase();
      return hay.includes(keyword);
    })
    .sort((a, b) => b.at.localeCompare(a.at));

  let limit = clampInt(args.limit, 20, MAX_LIMIT);
  if (from && args.order === "asc") matched.reverse();
  const picked = matched.slice(0, limit);
  if (!from && args.order === "asc") picked.reverse();

  const records = picked.map((row) => {
    const ref = `r${context.refs.size + 1}`;
    context.refs.set(ref, { entry: row.entry, ...(row.summary ? { summary: row.summary } : {}) });
    return { ref, at: row.at.slice(0, 16), ...row.fields };
  });

  const build = () =>
    JSON.stringify({
      ...(kind ? { kind } : {}),
      ...(from ? { from } : {}),
      ...(clampedFrom ? { clampedFrom: true } : {}),
      to,
      total: matched.length,
      records: records.slice(0, limit),
      ...(matched.length > limit ? { truncated: true } : {}),
    });
  let result = build();
  while (result.length > MAX_RESULT_CHARS && limit > 1) {
    limit = Math.floor(limit / 2);
    result = build();
  }
  const label = kind ? CARE_LABELS[kind] : "全部照护";
  const range = !from
    ? `${to === today ? "" : ` ${to.slice(5)} 及之前`}最近`
    : ` ${from === to ? from.slice(5) : `${from.slice(5)} 至 ${to.slice(5)}`} 的`;
  return {
    result,
    summary: `查了${range} ${Math.min(limit, records.length)} 条${label}记录`,
  };
}

function queryDailyStats(args: Record<string, unknown>, context: BotToolContext): ToolOutcome {
  const days = clampInt(args.days, 7, 30);
  const age = context.profile?.birthDate ? ageOn(context.profile.birthDate, localDate(context.now)) : null;
  return {
    result: buildStatsDigest(aggregateByDay(context.entries, days, localDate(context.now)), {
      ageMonths: age?.valid ? age.months : undefined,
      night: nightSummary(context.entries, deriveSleepSegments(context.entries), context.now),
    }),
    summary: `看了最近 ${days} 天的按天汇总`,
  };
}

function queryHealthSchedule(context: BotToolContext): ToolOutcome {
  if (!context.profile?.birthDate) {
    return fail("宝宝尚未填写出生日期，暂时无法推算疫苗与儿保日程。");
  }
  const today = localDate(context.now);
  const plan = context.profile.vaccinePlan ?? defaultVaccinePlan();
  const vTasks = vaccineTasks(context.profile, plan, context.vaccinations, today);
  const hTasks = healthCheckTasks(context.profile, context.profile.healthChecks ?? {}, today);
  const payload = {
    today,
    vaccines: {
      overdue: vTasks.filter((t) => t.status === "overdue").slice(0, 8),
      dueSoon: vTasks.filter((t) => t.status === "due-soon").slice(0, 8),
      doneCount: vTasks.filter((t) => t.status === "done").length,
      substitutedCount: vTasks.filter((t) => t.status === "substituted").length,
    },
    healthChecks: {
      overdue: hTasks
        .filter((t) => t.status === "overdue")
        .map((t) => ({ id: t.node.id, title: t.node.label, dueDate: t.dueDate })),
      dueSoon: hTasks
        .filter((t) => t.status === "due-soon")
        .map((t) => ({ id: t.node.id, title: t.node.label, dueDate: t.dueDate })),
      doneCount: hTasks.filter((t) => t.status === "done").length,
    },
  };
  return {
    result: JSON.stringify(payload),
    summary: "查了疫苗与儿保日程",
  };
}

function queryGrowthOverview(context: BotToolContext): ToolOutcome {
  const latest = latestMeasurement(context.entries);
  if (!latest) {
    return { result: JSON.stringify({ hasMeasurement: false }), summary: "查了生长测量" };
  }
  const profile = context.profile;
  const sex = profile?.sex;
  const weightSeries = profile ? growthSeries(context.entries, profile, "weightKg") : [];
  const heightSeries = profile ? growthSeries(context.entries, profile, "heightCm") : [];
  const headSeries = profile ? growthSeries(context.entries, profile, "headCm") : [];
  const bmiSeries = profile ? growthSeries(context.entries, profile, "bmi") : [];
  const latestOf = (series: ReturnType<typeof growthSeries>, metric: "weightKg" | "heightCm" | "headCm" | "bmi") => {
    const point = series.at(-1);
    if (!point) return undefined;
    return {
      date: point.date.slice(0, 10),
      value: point.value,
      months: Math.round(point.months * 10) / 10,
      band: percentileBand(sex, metric, point.months, point.value) ?? undefined,
    };
  };
  const bmi = bmiFrom(latest.weightKg, latest.heightCm);
  return {
    result: JSON.stringify({
      hasMeasurement: true,
      latestDate: latest.date.slice(0, 16),
      weightKg: latestOf(weightSeries, "weightKg") ?? (latest.weightKg ? { value: latest.weightKg } : undefined),
      heightCm: latestOf(heightSeries, "heightCm") ?? (latest.heightCm ? { value: latest.heightCm } : undefined),
      headCm: latestOf(headSeries, "headCm") ?? (latest.headCm ? { value: latest.headCm } : undefined),
      bmi: latestOf(bmiSeries, "bmi") ?? (bmi ? { value: bmi } : undefined),
      note: "百分位依据 WS/T 423-2022，只客观描述所处区间，不做发育判断。",
    }),
    summary: "查了生长测量与百分位区间",
  };
}

function queryTodayHandoff(context: BotToolContext): ToolOutcome {
  const summary = buildHandoffSummary(context.entries, {
    name: context.profile?.name,
    now: context.now,
  });
  return {
    result: JSON.stringify({ summary: summary || "今天还没有可汇总的照护记录。" }),
    summary: "生成了今日交接摘要",
  };
}

function applyCareFields(
  care: CareObservation,
  kind: CareKind,
  fields: Record<string, unknown>,
): string | null {
  const rules = EDITABLE_FIELDS[kind];
  for (const [field, rule] of Object.entries(rules)) {
    const value = fields[field];
    if (value === undefined || value === null) continue;
    if (rule === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) return `${field} 需要是有效数字。`;
    } else if (rule === "string") {
      if (typeof value !== "string") return `${field} 需要是文本。`;
    } else if (!rule.includes(value as string)) {
      return `${field} 只能是 ${rule.join("、")}。`;
    }
    Object.assign(care, { [field]: value });
  }
  if (kind === "sleep") {
    if (typeof fields.durationMinutes === "number") care.sleepState = "duration";
    else if (fields.sleepState === "duration" && !(care.durationMinutes && care.durationMinutes > 0)) {
      return "记录整段睡眠时长需要提供正数的 durationMinutes。";
    } else if (fields.sleepState !== undefined && fields.sleepState !== "duration") {
      delete care.durationMinutes;
    }
  }
  return null;
}

export function createCareRecordEntry(input: {
  babyId: string;
  kind: CareKind;
  at?: string;
  needsTimeConfirmation?: boolean;
  timeHint?: string;
  title?: string;
  note?: string;
  sourceText?: string;
  fields?: Record<string, unknown>;
  now: Date;
}): { ok: true; entry: GrowthEntry; requireConfirm: boolean } | { ok: false; error: string } {
  const fields = input.fields ?? {};
  let capturedAt = localDateTime(input.now);
  const requireConfirm = Boolean(input.needsTimeConfirmation) || HIGH_SENSITIVE_KINDS.has(input.kind);
  if (input.at !== undefined && input.at !== "") {
    if (!AT_RE.test(input.at) || localDateTime(new Date(input.at)) !== input.at) {
      return { ok: false, error: "时间格式需要写成 YYYY-MM-DDTHH:mm。" };
    }
    const maxAllowed = localDateTime(new Date(input.now.getTime() + 5 * 60_000));
    if (input.at > maxAllowed) {
      return { ok: false, error: "记录时间不能晚于当前时间。" };
    }
    capturedAt = input.at;
  }
  const care: CareObservation = {
    kind: input.kind,
    sourceText: (input.sourceText || input.title || CARE_LABELS[input.kind]).slice(0, 500),
  };
  const fieldErr = applyCareFields(care, input.kind, fields);
  if (fieldErr) return { ok: false, error: fieldErr };
  if (input.kind === "sleep" && !care.sleepState && !care.durationMinutes) {
    care.sleepState = "asleep";
  }
  if (input.kind === "diaper" && !care.diaper) {
    care.diaper = "changed";
  }
  const title = (input.title?.trim() || describeCare(care).replace(/^已记录/, "") || CARE_LABELS[input.kind]).slice(0, 48);
  const entry: GrowthEntry = {
    id: randomUUID(),
    babyId: input.babyId,
    title,
    note: (input.note ?? "").slice(0, 500),
    capturedAt,
    tag: CARE_LABELS[input.kind],
    milestone: false,
    favorite: false,
    updatedAt: input.now.toISOString(),
    deviceId: "babytime-bot",
    care,
  };
  const err = validateEntry(entry);
  if (err) return { ok: false, error: err };
  if (input.needsTimeConfirmation) {
    entry.capturedAt = "";
    if (input.timeHint && !care.sourceText.includes(input.timeHint)) {
      const hint = input.timeHint.slice(0, 499);
      care.sourceText = `${care.sourceText.slice(0, 499 - hint.length)} ${hint}`;
    }
  }
  return { ok: true, entry, requireConfirm };
}

export function assessCareRecordEvidence(
  originalText: string,
  kind: CareKind,
  fields: Record<string, unknown>,
  now: Date,
  at?: string,
) {
  const text = originalText.trim();
  const initial = writeDecision(text, kind, false);
  if (initial === "reject") return { decision: "reject" as const, needsTimeConfirmation: false, sourceText: text };
  const drafts = parseVoiceTranscript(text, now);
  const candidates = drafts.filter((draft) => draft.kind === kind);
  const provided = Object.entries(fields).filter(([key, value]) =>
    ALL_SAFE_FIELDS.includes(key as typeof ALL_SAFE_FIELDS[number]) && value !== undefined && value !== null);
  const matches = candidates.filter((draft) => provided.every(([key, value]) =>
    isDeepStrictEqual(draft[key as keyof typeof draft], value)));
  const match = matches.find(draft => draft.capturedAt === at) ?? matches[0];
  const candidate = match ?? candidates[0] ?? drafts.find((draft) => draft.needsTimeConfirmation);
  const needsTimeConfirmation = Boolean(candidate?.needsTimeConfirmation ||
    (at && candidate && at !== candidate.capturedAt) || (at && !candidate));
  const decision = !match || needsTimeConfirmation || initial === "review" || (matches.length > 1 && !at)
    ? "review" : writeDecision(match.sourceText, kind, false);
  return { decision, needsTimeConfirmation, sourceText: text, timeHint: candidate?.timeHint, match, candidates };
}

function createRecordTool(args: Record<string, unknown>, context: BotToolContext): ToolOutcome {
  const kind = args.kind as CareKind;
  if (!ALL_CARE_KINDS.includes(kind)) {
    return fail(`kind 必须是 ${ALL_CARE_KINDS.join("、")} 之一。`);
  }
  if (context.plans.length >= MAX_CREATE_BATCH) {
    return fail("一次最多记录 12 条，请分批发送。");
  }
  let fields =
    args.fields && typeof args.fields === "object" && !Array.isArray(args.fields)
      ? (args.fields as Record<string, unknown>)
      : {};
  if (kind === "feeding" && FEEDING_METHODS.includes(fields.feedingMethod as typeof FEEDING_METHODS[number])) {
    const otherFields = Object.entries(fields).filter(([key, value]) =>
      key !== "feedingMethod" && ALL_SAFE_FIELDS.includes(key as typeof ALL_SAFE_FIELDS[number]) && value !== undefined && value !== null);
    const candidates = parseVoiceTranscript(context.originalText ?? "", context.now).filter((draft) =>
      draft.kind === "feeding" && otherFields.every(([key, value]) => isDeepStrictEqual(draft[key as keyof typeof draft], value)));
    if (candidates.length && candidates.every((draft) => draft.feedingMethod === undefined)) {
      fields = { ...fields };
      delete fields.feedingMethod;
    }
  }
  const evidence = assessCareRecordEvidence(context.originalText ?? "", kind, fields, context.now,
    typeof args.at === "string" ? args.at : undefined);
  if (evidence.decision === "reject") return fail("这句话是提问或计划，不能作为已发生的记录。");
  if (evidence.match) {
    fields = { ...fields };
    for (const key of ALL_SAFE_FIELDS) {
      if (evidence.match[key] !== undefined) fields[key] ??= evidence.match[key];
    }
  }
  const sameKind = context.plans.flatMap(plan => plan.after).filter(record =>
    record.kind === "entry" && record.payload.care?.kind === kind);
  if (sameKind.length && sameKind.length >= (evidence.candidates?.length ?? 0)) {
    return fail("同一句照护事件已处理，请核对是否重复。");
  }
  const built = createCareRecordEntry({
    babyId: context.babyId,
    kind,
    at: typeof args.at === "string" && args.at ? args.at : evidence.match?.capturedAt,
    needsTimeConfirmation: args.needsTimeConfirmation === true || evidence.needsTimeConfirmation,
    timeHint: evidence.timeHint,
    title: typeof args.title === "string" ? args.title : undefined,
    note: typeof args.note === "string" ? args.note : undefined,
    sourceText: evidence.sourceText,
    fields,
    now: context.now,
  });
  if (!built.ok) return fail(built.error);
  const { entry } = built;
  const requireConfirm = built.requireConfirm || evidence.decision === "review";
  const summary = entrySummaryText(entry);
  context.plans.push(planCreateAction(entry, requireConfirm));
  return {
    result: JSON.stringify({ ok: true, status: requireConfirm ? "pending" : "planned", summary }),
    summary: `准备记录：${summary}`,
  };
}

function updateRecordTool(args: Record<string, unknown>, context: BotToolContext): ToolOutcome {
  if (context.plans.length) {
    return fail("修改记录和新增记录请分开发送。");
  }
  const found = context.refs.get(String(args.ref));
  const entry = found?.entry;
  if (!entry?.care) return fail("没有找到这个 ref，请先用 query_records 查询目标记录。");
  const fields =
    args.fields && typeof args.fields === "object" && !Array.isArray(args.fields)
      ? (args.fields as Record<string, unknown>)
      : {};
  const nextCare: CareObservation = { ...entry.care };
  let capturedAt = entry.capturedAt;
  if (fields.at !== undefined) {
    const at = String(fields.at);
    if (!AT_RE.test(at) || Number.isNaN(Date.parse(at))) return fail("at 格式需要是 YYYY-MM-DDTHH:mm。");
    if (at > localDateTime(new Date(context.now.getTime() + 5 * 60_000))) {
      return fail("时间不能晚于现在。");
    }
    capturedAt = at;
  }
  const fieldErr = applyCareFields(nextCare, entry.care.kind, fields);
  if (fieldErr) return fail(fieldErr);

  const nextEntry: GrowthEntry = {
    ...entry,
    title: typeof fields.title === "string" && fields.title.trim() ? fields.title.trim().slice(0, 48) : entry.title,
    note: typeof fields.note === "string" ? fields.note.slice(0, 500) : entry.note,
    capturedAt,
    updatedAt: context.now.toISOString(),
    deviceId: "babytime-bot",
    care: nextCare,
  };
  const err = validateEntry(nextEntry);
  if (err) return fail(err);
  const beforeSummary = entrySummaryText(entry);
  const afterSummary = entrySummaryText(nextEntry);
  if (
    entry.capturedAt === nextEntry.capturedAt &&
    entry.note === nextEntry.note &&
    entry.title === nextEntry.title &&
    isDeepStrictEqual(entry.care, nextEntry.care)
  ) {
    return fail("修改后的内容和原记录没有区别。");
  }
  try {
    context.plans.push(planExistingAction(entry, nextEntry, context.vaccinations));
  } catch (error) {
    if (error instanceof BotWriteConflict) return fail(error.message);
    throw error;
  }
  return {
    result: JSON.stringify({ ok: true, status: "pending", beforeSummary, afterSummary }),
    summary: "提出了修改草稿",
    final: true,
  };
}

function deleteRecordTool(args: Record<string, unknown>, context: BotToolContext): ToolOutcome {
  if (context.plans.length) {
    return fail("删除记录和新增记录请分开发送。");
  }
  const found = context.refs.get(String(args.ref));
  const entry = found?.entry;
  if (!entry) return fail("没有找到这个 ref，请先用 query_records 查询要删除的记录。");
  const beforeSummary = entrySummaryText(entry);
  context.plans.push(planExistingAction(entry, null, context.vaccinations));
  return {
    result: JSON.stringify({ ok: true, status: "pending", beforeSummary }),
    summary: "提出了删除确认",
    final: true,
  };
}

function saveMemoryTool(args: Record<string, unknown>, context: BotToolContext): ToolOutcome {
  const input = {
    babyId: context.babyId,
    category: args.category,
    scope: args.scope,
    content: args.content,
  };
  const normalized = normalizeMemoryInput(input);
  if (!normalized.ok) return fail(normalized.error);
  context.memoryWrites.push((sourceMsgId) => {
    const saved = saveMemoryEntry(context.botStore, { ...input, sourceMsgId });
    if (!saved.ok || saved.deduplicated) return;
    context.savedMemories.push({
      id: saved.memory.id,
      category: saved.memory.category,
      scope: saved.memory.scope,
      content: saved.memory.content,
    });
  });
  return {
    result: JSON.stringify({ ok: true, status: "planned", content: normalized.content }),
    summary: `准备记住「${normalized.content}」`,
  };
}

function deleteMemoryTool(args: Record<string, unknown>, context: BotToolContext): ToolOutcome {
  const rawId = typeof args.id === "string" ? args.id.trim() : "";
  if (!rawId) return fail("缺少记忆 id。");
  const visible = context.botStore.listMemories(context.babyId);
  const exact = visible.find((item) => item.id === rawId);
  let targetId = exact?.id;
  if (!targetId) {
    const matched = visible.filter((item) => item.id.startsWith(rawId));
    if (matched.length > 1) return fail("匹配到多条记忆，请提供更完整的记忆 id。");
    targetId = matched[0]?.id;
  }
  if (!targetId) return fail("没有找到对应的记忆。");
  context.memoryWrites.push(() => { context.botStore.deleteMemory(targetId); });
  return {
    result: JSON.stringify({ ok: true, status: "planned", id: targetId }),
    summary: "准备删除记忆",
  };
}

export function executeBotTool(
  name: string,
  args: Record<string, unknown>,
  context: BotToolContext,
): ToolOutcome {
  if (name === "query_records") return queryBotRecords(args, context);
  if (name === "daily_stats") return queryDailyStats(args, context);
  if (name === "get_health_schedule") return queryHealthSchedule(context);
  if (name === "get_growth_overview") return queryGrowthOverview(context);
  if (name === "get_today_handoff") return queryTodayHandoff(context);
  if (name === "create_care_record") return createRecordTool(args, context);
  if (name === "update_care_record") return updateRecordTool(args, context);
  if (name === "delete_care_record") return deleteRecordTool(args, context);
  if (name === "save_memory") return saveMemoryTool(args, context);
  if (name === "delete_memory") return deleteMemoryTool(args, context);
  return fail("未知工具。");
}

