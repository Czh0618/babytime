import type { AgentCard } from "../domain/agent.ts";
import type { EditProposal } from "../domain/agent-edit.ts";
import { localDate } from "../domain/date.ts";
import { MAX_MESSAGE_BATCH, type MessageOperation } from "../domain/message-management.ts";
import { MAX_HISTORY_TURNS, type AskTurn } from "./ask-records.ts";

const PREFIX = "babytime.agentChat.";
export const MAX_CHAT_MESSAGES = 50;
export const EXPIRED_PROPOSAL = "这条修改草稿没有确认，已作废，没有修改。";

export interface AgentChatCard extends AgentCard {
  entryId?: string;
}

export type AgentMessage = (
  | {
      kind: "parent";
      id: string;
      from: "parent";
      text: string;
      at?: string;
    }
  | {
      kind: "reply";
      id: string;
      from: "agent";
      text: string;
      cards?: AgentChatCard[];
      note?: string;
      toClassic?: boolean;
      edited?: boolean;
      at?: string;
    }
  | {
      kind: "choice";
      id: string;
      from: "agent";
      text: string;
      choiceFor: string;
      at?: string;
    }
  | {
      kind: "proposal";
      id: string;
      from: "agent";
      text: string;
      cards?: AgentChatCard[];
      note?: string;
      proposal: EditProposal;
      at?: string;
    }
  | {
      kind: "error";
      id: string;
      from: "agent";
      text: string;
      toClassic?: boolean;
      at?: string;
    }
) & { archivedMs?: number | null };

export type AgentMessageInput = AgentMessage extends infer T
  ? T extends AgentMessage
    ? Omit<T, "id">
    : never
  : never;

export interface AgentChat {
  messages: AgentMessage[];
  turns: AskTurn[];
}

function messageState(message: Pick<AgentMessage, "at" | "archivedMs">) {
  return {
    ...(message.at ? { at: message.at } : {}),
    ...(message.archivedMs !== undefined ? { archivedMs: message.archivedMs } : {}),
  };
}

export function applyLocalMessageOperation(
  chat: AgentChat,
  ids: string[],
  operation: MessageOperation,
  now = Date.now(),
): AgentChat {
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string" || !id.trim())) {
    throw new Error("请选择要整理的消息。");
  }
  if (!["archive", "restore", "delete"].includes(operation)) throw new Error("不支持的消息操作。");
  const selected = new Set(ids);
  if (selected.size > MAX_MESSAGE_BATCH) throw new Error(`一次最多整理 ${MAX_MESSAGE_BATCH} 条消息。`);
  const byId = new Map(chat.messages.map((message) => [message.id, message]));
  for (const id of selected) {
    const message = byId.get(id);
    if (!message) throw new Error("所选消息不存在，请刷新后重试。");
    if (message.kind === "proposal" && operation !== "restore") {
      throw new Error("请先确认或取消待确认草稿，再整理消息。");
    }
  }
  if (operation === "archive" && (!Number.isFinite(now) || now < 0)) throw new Error("整理时间不正确。");
  const messages = operation === "delete"
    ? chat.messages.filter((message) => !selected.has(message.id))
    : chat.messages.map((message): AgentMessage => {
        if (!selected.has(message.id)) return message;
        if (operation === "archive") return message.archivedMs == null ? { ...message, archivedMs: now } : message;
        if (message.archivedMs === undefined) return message;
        const { archivedMs, ...restored } = message;
        return restored;
      });
  return { ...chat, messages, turns: [] };
}

export function resolveChoiceMessage(message: AgentMessage): AgentMessage {
  if (message.kind !== "choice") return message;
  return {
    kind: "reply",
    id: message.id,
    from: "agent",
    text: message.text,
    ...messageState(message),
  };
}

export function confirmProposalMessage(
  message: AgentMessage,
  cards: AgentChatCard[],
): AgentMessage {
  if (message.kind !== "proposal") return message;
  return {
    kind: "reply",
    id: message.id,
    from: "agent",
    text: "已修改",
    cards,
    edited: true,
    ...messageState(message),
  };
}

export function cancelProposalMessage(
  message: AgentMessage,
  expired = false,
): AgentMessage {
  if (message.kind !== "proposal") return message;
  return {
    kind: "reply",
    id: message.id,
    from: "agent",
    text: expired ? EXPIRED_PROPOSAL : "已取消，没有修改。",
    ...messageState(message),
  };
}

export function undoSavedMessage(message: AgentMessage): AgentMessage {
  if (message.kind !== "reply") return message;
  return {
    kind: "reply",
    id: message.id,
    from: "agent",
    text: message.edited ? "已撤销这次修改。" : "已撤销，没有保存。",
    ...messageState(message),
  };
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const isText = (value: unknown): value is string => typeof value === "string";
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const AT_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/;

function validCards(value: unknown): AgentChatCard[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const ok = value.every(
    (card) =>
      isRecord(card) &&
      isText(card.kind) &&
      isText(card.title) &&
      (card.detail === undefined || isText(card.detail)) &&
      (card.entryId === undefined || isText(card.entryId)),
  );
  return ok ? (value as AgentChatCard[]) : undefined;
}

function normalizeAgentMessage(item: unknown): AgentMessage | null {
  if (!isRecord(item) || !isText(item.id) || !isText(item.text)) return null;
  if (item.kind === "proposal" || item.proposal !== undefined) return null;
  if (item.cards !== undefined && validCards(item.cards) === undefined) return null;
  const cards = validCards(item.cards);
  const at = isText(item.at) && AT_TIME_PATTERN.test(item.at) ? item.at : undefined;
  const archivedMs = item.archivedMs === null ||
    (typeof item.archivedMs === "number" && Number.isFinite(item.archivedMs) && item.archivedMs >= 0)
    ? item.archivedMs
    : undefined;
  const atPart = messageState({ at, archivedMs });

  if (item.kind === "parent") {
    return item.from === "parent"
      ? { kind: "parent", id: item.id, from: "parent", text: item.text, ...atPart }
      : null;
  }
  if (item.kind === "error") {
    return item.from === "agent"
      ? {
          kind: "error",
          id: item.id,
          from: "agent",
          text: item.text,
          ...(item.toClassic === true ? { toClassic: true } : {}),
          ...atPart,
        }
      : null;
  }
  if (item.kind === "choice") {
    return item.from === "agent" && isText(item.choiceFor)
      ? {
          kind: "choice",
          id: item.id,
          from: "agent",
          text: item.text,
          choiceFor: item.choiceFor,
          ...atPart,
        }
      : null;
  }
  if (item.kind === "reply") {
    return item.from === "agent"
      ? {
          kind: "reply",
          id: item.id,
          from: "agent",
          text: item.text,
          ...(cards ? { cards } : {}),
          ...(isText(item.note) ? { note: item.note } : {}),
          ...(item.toClassic === true ? { toClassic: true } : {}),
          ...(item.edited === true ? { edited: true } : {}),
          ...atPart,
        }
      : null;
  }
  if (item.kind !== undefined) return null;

  if (item.from === "parent") {
    return { kind: "parent", id: item.id, from: "parent", text: item.text, ...atPart };
  }
  if (item.from !== "agent") return null;
  if (item.failed === true) {
    return {
      kind: "error",
      id: item.id,
      from: "agent",
      text: item.text,
      ...(item.toClassic === true ? { toClassic: true } : {}),
      ...atPart,
    };
  }
  if (isText(item.choiceFor)) {
    return {
      kind: "choice",
      id: item.id,
      from: "agent",
      text: item.text,
      choiceFor: item.choiceFor,
      ...atPart,
    };
  }
  return {
    kind: "reply",
    id: item.id,
    from: "agent",
    text: item.text,
    ...(cards ? { cards } : {}),
    ...(isText(item.note) ? { note: item.note } : {}),
    ...(item.toClassic === true ? { toClassic: true } : {}),
    ...(item.edited === true ? { edited: true } : {}),
    ...atPart,
  };
}

export function readAgentChat(profileId: string): AgentChat {
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(PREFIX + profileId) ?? "null");
    if (!isRecord(parsed) || !Array.isArray(parsed.messages)) return { messages: [], turns: [] };
    const messages = parsed.messages
      .map(normalizeAgentMessage)
      .filter((item): item is AgentMessage => item !== null);
    const turns = (Array.isArray(parsed.turns) ? parsed.turns : []).filter(
      (item): item is AskTurn => isRecord(item) && isText(item.question) && isText(item.answer),
    );
    return { messages, turns };
  } catch {
    return { messages: [], turns: [] };
  }
}

export function writeAgentChat(profileId: string, chat: AgentChat): boolean {
  let activeCount = 0;
  let archivedCount = 0;
  const messages = [...chat.messages]
    .reverse()
    .filter((message) => message.archivedMs != null
      ? ++archivedCount <= MAX_CHAT_MESSAGES
      : ++activeCount <= MAX_CHAT_MESSAGES)
    .reverse()
    .map((message) => (message.kind === "proposal" ? cancelProposalMessage(message, true) : message));
  try {
    const store = storage();
    if (!store) return false;
    if (messages.length)
      store.setItem(
        PREFIX + profileId,
        JSON.stringify({ messages, turns: chat.turns.slice(-MAX_HISTORY_TURNS) }),
      );
    else store.removeItem(PREFIX + profileId);
    return true;
  } catch {
    return false;
  }
}

export function clearAgentChats(profileId?: string): void {
  try {
    const store = storage();
    if (!store) return;
    const keys = profileId
      ? [PREFIX + profileId]
      : Array.from({ length: store.length }, (_, index) => store.key(index)).filter(
          (key): key is string => !!key?.startsWith(PREFIX),
        );
    keys.forEach((key) => store.removeItem(key));
  } catch {
  }
}

export interface FeedDay<T> {
  key: string;
  label: string;
  items: T[];
}

function dayLabel(key: string, today: string): string {
  if (!key) return "更早";
  if (key === today) return "今天";
  const yesterday = new Date(`${today}T12:00`);
  yesterday.setDate(yesterday.getDate() - 1);
  if (key === localDate(yesterday)) return "昨天";
  const month = Number(key.slice(5, 7));
  const date = Number(key.slice(8, 10));
  return key.slice(0, 4) === today.slice(0, 4)
    ? `${month}月${date}日`
    : `${key.slice(0, 4)}年${month}月${date}日`;
}

// 连续段分组，不重排：消息本身就是时间序，没有 dayKey 的旧消息归「更早」。
export function groupFeedByDay<T extends { dayKey?: string }>(
  items: T[],
  today = localDate(),
): FeedDay<T>[] {
  const groups: FeedDay<T>[] = [];
  for (const item of items) {
    const dayKey = item.dayKey ?? "";
    const last = groups.at(-1);
    if (last && last.key === (dayKey || "earlier")) {
      last.items.push(item);
      continue;
    }
    groups.push({ key: dayKey || "earlier", label: dayLabel(dayKey, today), items: [item] });
  }
  return groups;
}
