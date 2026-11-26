import type { GrowthEntry } from "../types.ts";
import type { AgentCard } from "./agent.ts";
import type { AgentRef } from "./agent-tools.ts";
import { describeCare } from "./care-records.ts";
import { localDate } from "./date.ts";
import { deriveSleepSegments, formatMinutes, ongoingSleep } from "./sleep.ts";
import { aggregateByDay } from "./stats.ts";

export interface LocalAnswer {
  text: string;
  cards: Array<AgentCard | AgentRef>;
}

const LAST = "(?:上次|上一次|最近一次|最后一次|刚才)";
const WHEN = "(?:是|在)?(?:几点|什么时候|啥时候|多久了|过了多久|是多久前)";
const TOTAL = "今天(?:一共|总共)?";
const PATTERNS = {
  lastFeeding: new RegExp(`^${LAST}(?:喂奶|喝奶|吃奶)${WHEN}(?:喂的|喝的|吃的)?$`),
  lastDiaper: new RegExp(`^${LAST}(?:换尿布|换尿不湿|尿布)${WHEN}(?:换的)?$`),
  sleeping: /^(?:这一觉|这觉|现在)?(?:已经)?睡了多久了?$/,
  intake: new RegExp(`^${TOTAL}(?:喝了多少(?:奶|毫升|ml)?|奶量(?:是)?多少)$`),
  feedingCount: new RegExp(`^${TOTAL}(?:[喂喝吃]了(?:几|多少)次奶?|喂奶(?:几|多少)次)$`),
  diaperCount: new RegExp(`^${TOTAL}(?:换了(?:几|多少)次尿布|换尿布(?:几|多少)次|尿布换了(?:几|多少)次)$`),
};

/**
 * 本机就能算出的固定问法直接回答，不调用模型：没配 AI、离线时也能用。
 * 只认整句匹配的几种问法，带别的时间或条件的（「昨晚睡了多久」）一律交给模型。
 */
export function answerLocally(
  question: string,
  entries: GrowthEntry[],
  now = new Date(),
): LocalAnswer | undefined {
  const text = question.replace(/\s+/g, "").replace(/[?？。.!！吗呢呀啊]+$/, "").replace(/^宝宝/, "");
  const today = localDate(now);
  const when = (at: string) => (at.startsWith(today) ? at.slice(11, 16) : `${at.slice(5, 10)} ${at.slice(11, 16)}`);
  const ago = (at: string) => formatMinutes((now.getTime() - Date.parse(at)) / 60_000);
  const latest = (keep: (entry: GrowthEntry) => boolean) =>
    entries
      .filter((entry) => entry.capturedAt && Date.parse(entry.capturedAt) <= now.getTime() && keep(entry))
      .sort((a, b) => b.capturedAt.localeCompare(a.capturedAt))[0];
  const last = (label: string, entry: GrowthEntry | undefined): LocalAnswer =>
    entry
      ? {
          text: `上次${label}是 ${when(entry.capturedAt)}（${describeCare(entry.care!).replace(/^已记录/, "")}），距现在 ${ago(entry.capturedAt)}。`,
          cards: [{ entry }],
        }
      : { text: `还没有${label}记录。`, cards: [] };

  if (PATTERNS.lastFeeding.test(text))
    // 与经典模式「距上次喂奶」同一口径：辅食和吸奶不算。
    return last("喂奶", latest(({ care }) =>
      care?.kind === "feeding" && care.feedingMethod !== "solid" && care.feedingMethod !== "pump"));
  if (PATTERNS.lastDiaper.test(text))
    return last("换尿布", latest(({ care }) => care?.kind === "diaper"));
  if (PATTERNS.sleeping.test(text)) {
    const sleeping = ongoingSleep(entries, now);
    if (sleeping) {
      const summary = `还在睡 · 已睡 ${ago(sleeping.capturedAt)}`;
      return {
        text: `这一觉从 ${when(sleeping.capturedAt)} 开始，已经睡了 ${ago(sleeping.capturedAt)}。`,
        cards: [{ entry: sleeping, summary }],
      };
    }
    const done = deriveSleepSegments(entries).filter((segment) => !segment.ongoing).at(-1);
    return {
      text: done
        ? `现在没有进行中的睡眠记录。上一觉 ${when(done.start)} 睡到 ${when(done.end!)}，共 ${formatMinutes(done.minutes!)}。`
        : "还没有睡眠记录。",
      cards: [],
    };
  }

  const day = aggregateByDay(entries, 1, today)[0]!;
  const stat = (title: string, detail: string): AgentCard => ({ kind: "stat", title, detail });
  if (PATTERNS.intake.test(text)) {
    if (!day.feedingCount) return { text: "今天还没有喂奶记录。", cards: [] };
    return day.intakeMl
      ? {
          text: `今天记了 ${day.feedingCount} 次喂奶，写了奶量的合计 ${day.intakeMl} ml。`,
          cards: [stat("今日奶量", `${day.intakeMl} ml`)],
        }
      : { text: `今天记了 ${day.feedingCount} 次喂奶，都没有写奶量。`, cards: [] };
  }
  if (PATTERNS.feedingCount.test(text))
    return { text: `今天记了 ${day.feedingCount} 次喂奶。`, cards: [stat("今日喂奶", `${day.feedingCount} 次`)] };
  if (PATTERNS.diaperCount.test(text))
    return { text: `今天记了 ${day.diaperCount} 次换尿布。`, cards: [stat("今日换尿布", `${day.diaperCount} 次`)] };
  return undefined;
}
