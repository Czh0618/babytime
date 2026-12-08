export type MessageView = "active" | "archived";
export type MessageCategory = "all" | "chat" | "reminders" | "reports";
export type MessageOperation = "archive" | "restore" | "delete";

export const MAX_MESSAGE_BATCH = 200;

export interface ManagedMessage {
  id: string;
  archivedMs?: number | null;
  deletedMs?: number | null;
  report?: unknown;
  proactive?: boolean;
  ruleKind?: string;
}

const REPORT_RULES = new Set(["daily_digest", "weekly_digest", "monthly_digest", "handoff_summary"]);

export function messageCategory(message: ManagedMessage): Exclude<MessageCategory, "all"> {
  if (
    (typeof message.report === "object" && message.report !== null && !Array.isArray(message.report)) ||
    (message.ruleKind !== undefined && REPORT_RULES.has(message.ruleKind))
  ) return "reports";
  return message.proactive ? "reminders" : "chat";
}

export function filterManagedMessages<T extends ManagedMessage>(
  items: T[],
  view: MessageView,
  category: MessageCategory,
): T[] {
  return items.filter((item) =>
    item.deletedMs == null &&
    (item.archivedMs != null) === (view === "archived") &&
    (category === "all" || messageCategory(item) === category),
  );
}
