import type { AgentCard } from "../domain/agent.ts";
import type { EditProposal } from "../domain/agent-edit.ts";
import { MAX_HISTORY_TURNS, type AskTurn } from "./ask-records.ts";

const PREFIX = "babytime.agentChat.";
export const MAX_CHAT_MESSAGES = 50;
export const EXPIRED_PROPOSAL = "这条修改草稿没有确认，已作废，没有修改。";

export interface AgentChatCard extends AgentCard {
  /** 只存记录 id，内容按本机当前的记录渲染；记录删了卡片就不可点。 */
  entryId?: string;
}
export interface AgentMessage {
  id: string;
  from: "parent" | "agent";
  text: string;
  cards?: AgentChatCard[];
  note?: string;
  /** 说不清是记录还是提问时，让家长二选一。 */
  choiceFor?: string;
  failed?: boolean;
  toClassic?: boolean;
  /** 等家长确认的修改草稿；不落盘，刷新后作废。 */
  proposal?: EditProposal;
  edited?: boolean;
}
export interface AgentChat {
  messages: AgentMessage[];
  turns: AskTurn[];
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

/** 助手对话：按宝宝只存本机，不同步、不进备份；坏数据一律当作没有对话。 */
export function readAgentChat(profileId: string): AgentChat {
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(PREFIX + profileId) ?? "null");
    if (!isRecord(parsed) || !Array.isArray(parsed.messages)) return { messages: [], turns: [] };
    const messages = parsed.messages.filter(
      (item): item is AgentMessage =>
        isRecord(item) &&
        isText(item.id) &&
        (item.from === "parent" || item.from === "agent") &&
        isText(item.text) &&
        !item.proposal &&
        (item.cards === undefined ||
          (Array.isArray(item.cards) &&
            item.cards.every((card) => isRecord(card) && isText(card.kind) && isText(card.title)))),
    );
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
    .map(({ proposal, ...rest }) => (proposal ? { ...rest, text: EXPIRED_PROPOSAL, note: undefined } : rest));
  try {
    if (messages.length)
      storage()?.setItem(
        PREFIX + profileId,
        JSON.stringify({ messages, turns: chat.turns.slice(-MAX_HISTORY_TURNS) }),
      );
    else storage()?.removeItem(PREFIX + profileId);
  } catch {
    // 写不进（隐私模式或空间满）就只在本次打开期间保留。
  }
}

/** 不传 id 清掉所有宝宝的对话。 */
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
    /* 忽略 */
  }
}
