import { careReportText, refreshReport, reportSnapshotsDiffer, type CareReport } from "../../src/domain/care-report.ts";
import type { GrowthEntry } from "../../src/types.ts";
import type { BotStore } from "./store.ts";
import type { BotDataSnapshot, BotMessage } from "./types.ts";

function entriesForBaby(data: BotDataSnapshot, babyId: string): GrowthEntry[] {
  const includeUnscoped = data.profiles[0]?.id === babyId;
  return data.entries.filter((entry) => entry.babyId === babyId || (includeUnscoped && !entry.babyId));
}

export function refreshBotReport(
  botStore: BotStore,
  data: BotDataSnapshot,
  babyId: string,
  messageId: string,
  now = new Date(),
): BotMessage | undefined {
  if (!data.profiles.some((profile) => profile.id === babyId)) return undefined;
  const message = botStore.getMessage(messageId);
  if (!message || message.babyId !== babyId || message.deletedMs != null || !message.meta.report) return undefined;
  const report = refreshReport(message.meta.report, entriesForBaby(data, babyId), now);
  return botStore.addMessage({
    babyId,
    role: "assistant",
    content: careReportText(report),
    cards: report.metrics.map((metric) => ({ kind: "stat", title: metric.label, detail: metric.value })),
    meta: { report },
    source: "chat",
  });
}

export function markReportChanges(
  messages: BotMessage[],
  data: BotDataSnapshot,
  babyId: string,
  now = new Date(),
): Array<BotMessage & { reportChanged?: boolean }> {
  if (!data.profiles.some((profile) => profile.id === babyId)) return messages;
  const entries = entriesForBaby(data, babyId);
  const cache = new Map<string, CareReport>();
  return messages.map((message) => {
    const report = message.meta.report;
    if (message.babyId !== babyId || message.deletedMs != null || !report) return message;
    const key = JSON.stringify([report.period, report.from, report.to, report.totalDays]);
    let current = cache.get(key);
    if (!current) {
      current = refreshReport(report, entries, now);
      cache.set(key, current);
    }
    return { ...message, reportChanged: reportSnapshotsDiffer(report, current) };
  });
}
