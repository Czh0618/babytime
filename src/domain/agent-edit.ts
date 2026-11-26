import type { EntryDraft, GrowthEntry } from "../types.ts";
import { DIAPER_STATES } from "./ai.ts";
import type { ChatTool, ToolOutcome } from "./agent.ts";
import { fail, type AgentKind, type AgentRef } from "./agent-tools.ts";
import { describeCare } from "./care-records.ts";
import {
  BREAST_SIDES,
  FEEDING_METHODS,
  SLEEP_KINDS,
  type CareObservation,
} from "./care-types.ts";
import { localDateTime } from "./date.ts";
import { validateEntry } from "./records.ts";

/** 对话修改能动的字段；备注、原话、标题等自由文本不在其中。 */
const EDITABLE: Record<AgentKind, Partial<Record<keyof CareObservation, "number" | readonly string[]>>> = {
  feeding: {
    amountMl: "number", feedingMinutes: "number", leftMinutes: "number", rightMinutes: "number",
    feedingMethod: FEEDING_METHODS, breastSide: BREAST_SIDES,
  },
  sleep: { durationMinutes: "number", sleepState: ["asleep", "awake"], sleepKind: SLEEP_KINDS },
  diaper: { diaper: DIAPER_STATES },
  measurement: { weightKg: "number", heightCm: "number", headCm: "number" },
};

export const EDIT_TOOL: ChatTool = {
  type: "function",
  function: {
    name: "propose_edit",
    description:
      "对 query_records 查到的一条记录提出修改。只生成草稿，家长确认后才保存；一次提问只能提一条。",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "query_records 返回的 ref，例如 r1" },
        fields: {
          type: "object",
          description:
            "只写要改的字段和新值。at 时间（YYYY-MM-DDTHH:mm）；喂奶 amountMl、feedingMinutes、leftMinutes、rightMinutes、feedingMethod（breast 亲喂 / bottle-formula 配方奶 / bottle-breastmilk 瓶喂母乳 / solid 辅食 / pump 吸奶）、breastSide（left / right / both）；睡眠 durationMinutes、sleepState（asleep / awake）、sleepKind（nap 小睡 / night 夜睡 / catch-up 补觉）；尿布 diaper（wet 尿湿 / dirty 便便 / mixed 都有 / changed 只是换了）；测量 weightKg、heightCm、headCm。",
        },
      },
      required: ["ref", "fields"],
    },
  },
};

export interface EditProposal {
  entry: GrowthEntry;
  /** 修改前的内容，撤销时写回。 */
  previous: EntryDraft;
  draft: EntryDraft;
  before: string;
  after: string;
}

const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/** 只算出修改草稿并校验，不写入任何东西；保存由家长在界面上确认后走现有的 saveEntry。 */
export function proposeEdit(
  args: Record<string, unknown>,
  context: { refs: Map<string, AgentRef>; edits: EditProposal[]; now?: Date },
): ToolOutcome {
  const entry = context.refs.get(String(args.ref))?.entry;
  if (!entry?.care) return fail("没有这个 ref。先用 query_records 查到要改的记录，再用它返回的 ref。");
  if (context.edits.length) return fail("一次只能提一条修改，等家长确认后再提下一条。");
  const fields =
    args.fields && typeof args.fields === "object" ? (args.fields as Record<string, unknown>) : {};
  const care: CareObservation = { ...entry.care };
  let capturedAt = entry.capturedAt;
  if (fields.at !== undefined) {
    const at = String(fields.at);
    if (!AT.test(at) || Number.isNaN(Date.parse(at))) return fail("at 要写成 YYYY-MM-DDTHH:mm。");
    if (at > localDateTime(context.now)) return fail("时间不能晚于现在。");
    capturedAt = at;
  }
  for (const [field, rule] of Object.entries(EDITABLE[care.kind as AgentKind])) {
    const value = fields[field];
    if (value === undefined) continue;
    if (rule === "number" ? typeof value !== "number" || !Number.isFinite(value) : !rule.includes(value as string))
      return fail(rule === "number" ? `${field} 需要是数字。` : `${field} 只能是 ${rule.join("、")}。`);
    Object.assign(care, { [field]: value });
  }
  // 睡眠分段按 durationMinutes 优先于 sleepState 推导，两者要一起改，否则改了不生效。
  if (care.kind === "sleep") {
    if (typeof fields.durationMinutes === "number") care.sleepState = "duration";
    else if (fields.sleepState !== undefined) delete care.durationMinutes;
  }
  const previous: EntryDraft = {
    title: entry.title, note: entry.note, capturedAt: entry.capturedAt, tag: entry.tag,
    milestone: entry.milestone, start: entry.start, end: entry.end, care: entry.care,
    activityId: entry.activityId,
  };
  const draft: EntryDraft = { ...previous, capturedAt, care };
  const error = validateEntry(draft);
  if (error) return fail(error);
  const said = (item: EntryDraft) =>
    `${item.capturedAt.slice(5, 16).replace("T", " ")} ${describeCare(item.care!).replace(/^已记录/, "")}`;
  if (said(previous) === said(draft)) return fail("和现在的记录没有区别，或者这项内容只能点开记录修改。");
  context.edits.push({ entry, previous, draft, before: said(previous), after: said(draft) });
  return { result: JSON.stringify({ ok: true }), summary: "", final: true };
}
