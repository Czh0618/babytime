import type { AgentCard } from "../domain/agent.ts";
import type { EditProposal } from "../domain/agent-edit.ts";
import { MAX_HISTORY_TURNS, type AskTurn } from "./ask-records.ts";

const PREFIX = "babytime.agentChat.";
export const MAX_CHAT_MESSAGES = 50;
export const EXPIRED_PROPOSAL = "这条修改草稿没有确认，已作废，没有修改。";

export interface AgentChatCard extends AgentCard {
  entryId?: string;
}

export type AgentMessage =
  | {
      kind: "parent";
      id: string;
      from: "parent";
      text: string;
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
    }
  | {
      kind: "choice";
      id: string;
      from: "agent";
      text: string;
      choiceFor: string;
    }
  | {
      kind: "proposal";
      id: string;
      from: "agent";
      text: string;
      cards?: AgentChatCard[];
      note?: string;
      proposal: EditProposal;
    }
  | {
      kind: "error";
      id: string;
      from: "agent";
      text: string;
      toClassic?: boolean;
    };

export type AgentMessageInput = AgentMessage extends infer T
  ? T extends AgentMessage
    ? Omit<T, "id">
    : never
  : never;

export interface AgentChat {
  messages: AgentMessage[];
  turns: AskTurn[];
}

export function resolveChoiceMessage(message: AgentMessage): AgentMessage {
  if (message.kind !== "choice") return message;
  return {
    kind: "reply",
    id: message.id,
    from: "agent",
    text: message.text,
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
  };
}

export function undoSavedMessage(message: AgentMessage): AgentMessage {
  if (message.kind !== "reply") return message;
  return {
    kind: "reply",
    id: message.id,
    from: "agent",
    text: message.edited ? "已撤销这次修改。" : "已撤销，没有保存。",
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

  if (item.kind === "parent") {
    return item.from === "parent"
      ? { kind: "parent", id: item.id, from: "parent", text: item.text }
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
        }
      : null;
  }
  if (item.kind !== undefined) return null;

  if (item.from === "parent") {
    return { kind: "parent", id: item.id, from: "parent", text: item.text };
  }
  if (item.from !== "agent") return null;
  if (item.failed === true) {
    return {
      kind: "error",
      id: item.id,
      from: "agent",
      text: item.text,
      ...(item.toClassic === true ? { toClassic: true } : {}),
    };
  }
  if (isText(item.choiceFor)) {
    return {
      kind: "choice",
      id: item.id,
      from: "agent",
      text: item.text,
      choiceFor: item.choiceFor,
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

export function writeAgentChat(profileId: string, chat: AgentChat): void {
  const messages = chat.messages
    .slice(-MAX_CHAT_MESSAGES)
    .map((message) => (message.kind === "proposal" ? cancelProposalMessage(message, true) : message));
  try {
    if (messages.length)
      storage()?.setItem(
        PREFIX + profileId,
        JSON.stringify({ messages, turns: chat.turns.slice(-MAX_HISTORY_TURNS) }),
      );
    else storage()?.removeItem(PREFIX + profileId);
  } catch {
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
