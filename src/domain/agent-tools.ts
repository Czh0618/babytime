import type { GrowthEntry } from "../types.ts";
import { buildStatsDigest } from "./ai.ts";
import type { ChatTool, ToolOutcome } from "./agent.ts";
import { CARE_LABELS, type CareObservation } from "./care-types.ts";
import { localDate } from "./date.ts";
import { deriveSleepSegments, ongoingSleep } from "./sleep.ts";
import { aggregateByDay, nightSummary } from "./stats.ts";

/** 体温、用药、接种不进工具：这类问题本来就不交给模型回答。 */
export const AGENT_KINDS = ["feeding", "sleep", "diaper", "measurement"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

/** 只有枚举和数值；备注、原话、标题、食物、药名等自由文本一律不出本机。 */
const SAFE_FIELDS = [
  "amountMl", "durationMinutes", "feedingMethod", "breastSide", "leftMinutes",
  "rightMinutes", "feedingMinutes", "sleepState", "sleepKind", "diaper",
  "weightKg", "heightCm", "headCm",
] as const satisfies ReadonlyArray<keyof CareObservation>;

const MAX_SPAN_DAYS = 31;
const MAX_LIMIT = 50;
export const MAX_RESULT_CHARS = 4000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const AGENT_TOOLS: ChatTool[] = [
  {
    type: "function",
    function: {
      name: "query_records",
      description:
        "按类型查逐条照护记录，返回时间和数量，每条带一个 ref。不传 from 时返回 to 之前最近的 limit 条，适合「上次」「最近一次」；传 from 查某一天或某几天。sleep 返回配对好的睡眠分段：at 入睡、end 醒来、minutes 时长；ongoing 为 true 表示还在睡，elapsedMinutes 是已睡分钟数。",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...AGENT_KINDS], description: "feeding 喂奶，sleep 睡眠，diaper 尿布，measurement 生长测量" },
          from: { type: "string", description: "起始本地日期 YYYY-MM-DD；不传就不限起始日期" },
          to: { type: "string", description: "结束本地日期 YYYY-MM-DD，默认今天；与 from 最多相隔 31 天" },
          order: { type: "string", enum: ["asc", "desc"], description: "按时间排序，默认 desc（最近的在前）" },
          limit: { type: "integer", description: "最多返回几条，默认 20，上限 50" },
        },
        required: ["kind"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "daily_stats",
      description:
        "最近若干天按天汇总的喂奶次数、奶量、睡眠小时、尿布次数。需要合计或看趋势时用它，不要自己加总逐条记录。",
      parameters: {
        type: "object",
        properties: { days: { type: "integer", description: "天数，默认 7，上限 30" } },
      },
    },
  },
];

export interface AgentToolContext {
  entries: GrowthEntry[];
  now?: Date;
  ageMonths?: number;
  /** 传入时每条结果带一个只在本次问答内有效的 ref，回答里用它指回本机记录。 */
  refs?: Map<string, AgentRef>;
}
export interface AgentRef {
  entry: GrowthEntry;
  /** 睡眠分段这类由多条记录配对出来的结果，卡片上显示这句而不是单条记录的描述。 */
  summary?: string;
}
interface Found extends Partial<AgentRef> {
  at: string;
  fields: Record<string, unknown>;
}

export const fail = (message: string): ToolOutcome => ({
  result: JSON.stringify({ error: message }),
  summary: "",
  failed: true,
});

function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T12:00`);
  value.setDate(value.getDate() + days);
  return localDate(value);
}

function clampInt(value: unknown, fallback: number, max: number): number {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number >= 1 ? Math.min(number, max) : fallback;
}

function entryRows(kind: AgentKind, entries: GrowthEntry[]): Found[] {
  return entries
    .filter((entry) => entry.care?.kind === kind && entry.capturedAt)
    .map((entry) => {
      const fields: Record<string, unknown> = {};
      for (const field of SAFE_FIELDS) {
        const value = entry.care![field];
        if (typeof value === "number" || typeof value === "string") fields[field] = value;
      }
      return { at: entry.capturedAt, fields, entry };
    });
}

/** 睡眠按配对后的分段返回，时长由本机算好，不让模型拿睡着/醒来两个时刻做减法。 */
function sleepRows(entries: GrowthEntry[], now: Date): Found[] {
  const sleeping = ongoingSleep(entries, now);
  const byStart = new Map(
    entries.filter((entry) => entry.care?.kind === "sleep").map((entry) => [entry.capturedAt, entry]),
  );
  return deriveSleepSegments(entries).flatMap((segment): Found[] => {
    const base = { at: segment.start, entry: byStart.get(segment.start) };
    if (!segment.ongoing) {
      const minutes = Math.round(segment.minutes!);
      return [{
        ...base,
        fields: { end: segment.end!.slice(0, 16), minutes, sleepKind: segment.kind },
        summary: `睡到 ${segment.end!.slice(11, 16)} · ${minutes} 分钟`,
      }];
    }
    if (sleeping?.capturedAt !== segment.start) return [];
    const elapsedMinutes = Math.floor((now.getTime() - Date.parse(segment.start)) / 60_000);
    return [{
      ...base,
      fields: { ongoing: true, elapsedMinutes, sleepKind: segment.kind },
      summary: `还在睡 · 已睡 ${elapsedMinutes} 分钟`,
    }];
  });
}

function queryRecords(args: Record<string, unknown>, context: AgentToolContext): ToolOutcome {
  const kind = args.kind as AgentKind;
  if (!AGENT_KINDS.includes(kind)) return fail("只能查 feeding、sleep、diaper、measurement。");
  const now = context.now ?? new Date();
  const today = localDate(now);
  if (args.to !== undefined && args.to !== "" && (typeof args.to !== "string" || !DATE.test(args.to) || Number.isNaN(Date.parse(args.to)))) {
    return fail("to 日期格式需要写成 YYYY-MM-DD。");
  }
  if (args.from !== undefined && args.from !== "" && (typeof args.from !== "string" || !DATE.test(args.from) || Number.isNaN(Date.parse(args.from)))) {
    return fail("from 日期格式需要写成 YYYY-MM-DD。");
  }
  const to = typeof args.to === "string" && DATE.test(args.to) ? args.to : today;
  let from = typeof args.from === "string" && DATE.test(args.from) ? args.from : undefined;
  if (from && from > to) return fail("from 不能晚于 to。");
  const earliest = shiftDate(to, -MAX_SPAN_DAYS);
  const clampedFrom = Boolean(from && from < earliest);
  if (clampedFrom) from = earliest;
  const matched = (kind === "sleep" ? sleepRows(context.entries, now) : entryRows(kind, context.entries))
    .filter((found) => {
      const day = found.at.slice(0, 10);
      return day <= to && (!from || day >= from);
    })
    .sort((a, b) => b.at.localeCompare(a.at));
  let limit = clampInt(args.limit, 20, MAX_LIMIT);
  // 传了 from 按要求的顺序取前 limit 条；没传就取最近的 limit 条，再按要求的顺序排。
  if (from && args.order === "asc") matched.reverse();
  const picked = matched.slice(0, limit);
  if (!from && args.order === "asc") picked.reverse();
  const rows = picked.map((found) => {
    const ref = context.refs && found.entry ? `r${context.refs.size + 1}` : undefined;
    if (ref) context.refs!.set(ref, { entry: found.entry!, ...(found.summary ? { summary: found.summary } : {}) });
    return { ...(ref ? { ref } : {}), at: found.at.slice(0, 16), ...found.fields };
  });
  const build = () => JSON.stringify({
    kind, ...(from ? { from } : {}), ...(clampedFrom ? { clampedFrom: true } : {}), to, total: matched.length,
    records: rows.slice(0, limit),
    ...(matched.length > limit ? { truncated: true } : {}),
  });
  let result = build();
  while (result.length > MAX_RESULT_CHARS && limit > 1) {
    limit = Math.floor(limit / 2);
    result = build();
  }
  const range = !from
    ? `${to === today ? "" : ` ${to.slice(5)} 及之前`}最近`
    : ` ${from === to ? from.slice(5) : `${from.slice(5)} 至 ${to.slice(5)}`} 的`;
  return {
    result,
    summary: `查了${range} ${Math.min(limit, rows.length)} 条${CARE_LABELS[kind]}记录`,
  };
}

function dailyStats(args: Record<string, unknown>, context: AgentToolContext): ToolOutcome {
  const days = clampInt(args.days, 7, 30);
  const now = context.now ?? new Date();
  return {
    result: buildStatsDigest(aggregateByDay(context.entries, days, localDate(now)), {
      ageMonths: context.ageMonths,
      night: nightSummary(context.entries, deriveSleepSegments(context.entries), now),
    }),
    summary: `看了最近 ${days} 天的按天汇总`,
  };
}

export function executeAgentTool(
  name: string,
  args: Record<string, unknown>,
  context: AgentToolContext,
): ToolOutcome {
  if (name === "query_records") return queryRecords(args, context);
  if (name === "daily_stats") return dailyStats(args, context);
  return fail("没有这个工具。");
}
