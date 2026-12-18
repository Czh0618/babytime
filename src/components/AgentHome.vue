<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type Component } from "vue";
import {
  Baby,
  Bell,
  BookmarkCheck,
  Brain,
  ChartColumn,
  ChevronDown,
  ChevronUp,
  FileChartColumn,
  HeartPulse,
  Mic,
  Milk,
  Moon,
  MoreHorizontal,
  NotebookPen,
  Pill,
  RefreshCw,
  Ruler,
  SendHorizontal,
  Share2,
  Syringe,
  Thermometer,
} from "@lucide/vue";
import {
  BOT_CHAT_MAX_LENGTH,
  type BotAction,
  type BotCard,
  type BotMemorySummary,
  type BotMessage,
} from "../../server/bot/types";
import type { GrowthEntry } from "../types";
import type { VoiceDraft } from "../domain/care-types";
import type { CareReport } from "../domain/care-report";
import {
  MAX_MESSAGE_BATCH,
  filterManagedMessages,
  type MessageCategory,
  type MessageOperation,
  type MessageView,
} from "../domain/message-management";
import { classifyHomeInput, type AgentCard } from "../domain/agent";
import { canDirectSaveVoice } from "../domain/voice-direct";
import { describeCare } from "../domain/care-records";
import { formatTime, localDate, localDateTime } from "../domain/date";
import { createId } from "../domain/id";
import { aiAvailable, aiErrorMessage } from "../lib/ai-service";
import type { EditProposal } from "../domain/agent-edit";
import { askRecords } from "../lib/ask-records";
import {
  applyLocalMessageOperation,
  cancelProposalMessage,
  confirmProposalMessage,
  groupFeedByDay,
  readAgentChat,
  resolveChoiceMessage,
  undoSavedMessage,
  writeAgentChat,
  type AgentChatCard as Card,
  type AgentMessage as Message,
  type AgentMessageInput,
  type FeedDay,
} from "../lib/agent-chat";
import {
  cancelBotActionApi,
  classifyBotChatError,
  confirmBotActionApi,
  deleteBotMemoryApi,
  fetchBotFeed,
  fetchBotStatus,
  getBotChatRecoveries,
  markBotFeedRead,
  manageBotMessagesApi,
  refreshReportApi,
  resolveReminder,
  sendBotChat,
  undoBotActionApi,
} from "../lib/bot-service";
import { SyncApiError } from "../lib/sync-service";
import {
  initialAssistantChannel,
  isAssistantBusy,
  isCloudChannelVisible,
  transitionAssistantChannel,
  type AssistantActivity,
  type AssistantChannelEvent,
} from "../domain/assistant-state";
import BotMemoryDialog from "./BotMemoryDialog.vue";
import BotRulesDialog from "./BotRulesDialog.vue";
import ReportShareDialog from "./ReportShareDialog.vue";
import MessageManagementBar from "./MessageManagementBar.vue";
import MessageDeleteDialog from "./MessageDeleteDialog.vue";

const props = defineProps<{
  profileId: string;
  entries: GrowthEntry[];
  ageMonths?: number;
  babyName?: string;
  recent?: { id: string } | null;
  syncEnabled?: boolean;
  onPullSync?: () => Promise<void>;
  save: (drafts: VoiceDraft[], batchId: string) => Promise<boolean>;
  applyEdit: (proposal: EditProposal) => Promise<boolean>;
}>();
const emit = defineEmits<{
  voice: [text?: string];
  classic: [];
  open: [entry: GrowthEntry];
  undo: [id: string];
  edit: [id: string];
}>();

const ICONS: Record<AgentCard["kind"] | "health" | "memory", Component> = {
  feeding: Milk,
  sleep: Moon,
  diaper: Baby,
  measurement: Ruler,
  temperature: Thermometer,
  medicine: Pill,
  vaccination: Syringe,
  note: NotebookPen,
  stat: ChartColumn,
  health: HeartPulse,
  memory: BookmarkCheck,
};
const COLLAPSE_TEXT_LENGTH = 150;

const input = ref("");
const todayExpanded = ref(false);
const channel = ref(initialAssistantChannel(Boolean(props.syncEnabled)));
const activity = ref<AssistantActivity>({ kind: "idle" });
const cloudError = ref("");
const cloudMessages = ref<BotMessage[]>([]);
const memoryDialogOpen = ref(false);
const rulesDialogOpen = ref(false);
const reportPickerOpen = ref(false);
const reportRequest = ref("本周周报");
const selectedReport = ref<CareReport>();
const optimisticChatIds = new Set<string>();
const expandedIds = ref(new Set<string>());
const messageView = ref<MessageView>("active");
const messageCategory = ref<MessageCategory>("all");
const selecting = ref(false);
const selectedIds = ref(new Set<string>());
const deleteIds = ref<string[]>();
const managementInfo = ref("");
const loadingFeed = ref(false);
const hasMore = ref(false);
const nextCursor = ref<string | null>(null);
let disposed = false;

const isLongText = (message: FeedItem) => message.text.length > COLLAPSE_TEXT_LENGTH;
const isCollapsed = (message: FeedItem) =>
  isLongText(message) && !expandedIds.value.has(message.id);

function toggleExpanded(id: string) {
  const next = new Set(expandedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expandedIds.value = next;
}

function sendChannel(event: AssistantChannelEvent) {
  channel.value = transitionAssistantChannel(channel.value, event);
}

const cloudMode = computed(() => isCloudChannelVisible(channel.value));
const probingCloud = computed(() => channel.value.mode === "probing_cloud");
const busy = computed(() => isAssistantBusy(channel.value, activity.value));
const sendingChat = computed(() => activity.value.kind === "sending_chat");
const conversationView = computed(() => messageView.value === "active" && messageCategory.value === "all");
const canManageMessages = computed(() => !cloudMode.value || channel.value.mode === "cloud_ready");
const managementBusy = computed(() => busy.value || loadingFeed.value);
const allowBusinessActions = computed(() => !selecting.value && messageView.value === "active");
const usingClientModel = computed(
  () =>
    channel.value.mode === "cloud_ready" && channel.value.clientModelSupported && aiAvailable(),
);

const saved = readAgentChat(props.profileId);
const messages = ref<Message[]>(saved.messages);
const lastSaved = ref<string>();
const turns = saved.turns;
watch(messages, () => writeAgentChat(props.profileId, { messages: messages.value, turns }), { deep: true });
const entryById = computed(() => new Map(props.entries.map((entry) => [entry.id, entry])));
const entryOf = (card: { entryId?: string }) => (card.entryId ? entryById.value.get(card.entryId) : undefined);
const log = ref<HTMLElement>();
const dock = ref<HTMLElement>();
const dockHeight = ref(0);
const dockObserver = new ResizeObserver((entries) => {
  dockHeight.value = Math.ceil(entries[0]?.contentRect.height ?? 0);
});
watch(dock, (element, previous) => {
  if (previous) dockObserver.unobserve(previous);
  if (element) dockObserver.observe(element);
  else dockHeight.value = 0;
}, { flush: "post" });

const datedTime = (at: string) => {
  const currentDay = localDate();
  return `${at.startsWith(currentDay) ? "" : `${at.slice(5, 10)} `}${formatTime(at)}`;
};
const careCard = (care: NonNullable<GrowthEntry["care"]>, at: string): Card => ({
  kind: care.kind,
  title: `${datedTime(at)} ${describeCare(care).replace(/^已记录/, "")}`.trim(),
});
const entryCard = (entry: GrowthEntry, summary?: string): Card => ({
  ...careCard(entry.care!, entry.capturedAt),
  ...(summary ? { title: `${datedTime(entry.capturedAt)} ${summary}` } : {}),
  entryId: entry.id,
});

const todayCards = computed(() => {
  const currentDay = localDate();
  return props.entries
    .filter((entry) => entry.care && entry.capturedAt.startsWith(currentDay))
    .sort((a, b) => a.capturedAt.localeCompare(b.capturedAt))
    .map((entry) => entryCard(entry));
});
const latestTodayCard = computed(() => todayCards.value.at(-1));
const recentTodayCards = computed(() => [...todayCards.value].reverse());
watch(todayCards, (cards) => {
  if (!cards.length) todayExpanded.value = false;
});

function openTodayCard(card: Card) {
  const entry = entryOf(card);
  if (entry) emit("open", entry);
}

interface FeedItem {
  id: string;
  localKind?: Message["kind"];
  from: "parent" | "agent";
  text: string;
  cards?: Array<BotCard | Card>;
  note?: string;
  choiceFor?: string;
  failed?: boolean;
  toClassic?: boolean;
  proposal?: EditProposal;
  edited?: boolean;
  proactive?: boolean;
  processedMs?: number;
  reportChanged?: boolean;
  action?: BotAction;
  savedMemories?: BotMemorySummary[];
  report?: CareReport;
  at?: string;
  dayKey?: string;
  archivedMs?: number | null;
  deletedMs?: number | null;
  ruleKind?: string;
}

function toLocalFeedItem(msg: Message): FeedItem {
  switch (msg.kind) {
    case "parent":
      return { id: msg.id, localKind: msg.kind, from: "parent", text: msg.text };
    case "choice":
      return {
        id: msg.id,
        localKind: msg.kind,
        from: "agent",
        text: msg.text,
        choiceFor: msg.choiceFor,
      };
    case "proposal":
      return {
        id: msg.id,
        localKind: msg.kind,
        from: "agent",
        text: msg.text,
        cards: msg.cards,
        note: msg.note,
        proposal: msg.proposal,
      };
    case "error":
      return {
        id: msg.id,
        localKind: msg.kind,
        from: "agent",
        text: msg.text,
        failed: true,
        toClassic: msg.toClassic,
      };
    case "reply":
      return {
        id: msg.id,
        localKind: msg.kind,
        from: "agent",
        text: msg.text,
        cards: msg.cards,
        note: msg.note,
        toClassic: msg.toClassic,
        edited: msg.edited,
      };
  }
}

function toFeedNote(msg: BotMessage): string {
  if (msg.source === "proactive") return "主动提醒 · 来自同步服务";
  const parts: string[] = [];
  if (msg.meta?.looked?.length) parts.push(...msg.meta.looked);
  if (msg.meta?.local) parts.push("规则直答");
  if (msg.action?.status === "applied") parts.push("已保存并同步");
  if (msg.action?.status === "cancelled") parts.push("已取消");
  if (msg.action?.status === "undone") parts.push("已撤销");
  return parts.join(" · ");
}

const messageItems = computed<FeedItem[]>(() => cloudMode.value
  ? cloudMessages.value.map((msg) => ({
      id: msg.id,
      from: msg.role === "user" ? "parent" : "agent",
      text: msg.content,
      cards: msg.cards,
      note: msg.role === "assistant" ? toFeedNote(msg) : undefined,
      proactive: msg.source === "proactive",
      processedMs: msg.processedMs,
      reportChanged: msg.reportChanged,
      action: msg.action,
      savedMemories: msg.meta?.savedMemories,
      report: msg.meta?.report,
      ruleKind: msg.meta?.ruleKind,
      archivedMs: msg.archivedMs,
      deletedMs: msg.deletedMs,
      at: localDateTime(new Date(msg.createdMs)),
      dayKey: localDate(new Date(msg.createdMs)),
    }))
  : messages.value.map((msg) => ({
      ...toLocalFeedItem(msg),
      archivedMs: msg.archivedMs,
      at: msg.at,
      dayKey: msg.at?.slice(0, 10),
    })));

const visibleMessages = computed(() => filterManagedMessages(messageItems.value, messageView.value, messageCategory.value));

function canSelectMessage(message: FeedItem) {
  return !optimisticChatIds.has(message.id) && !message.proposal && message.action?.status !== "pending";
}

const selectableMessages = computed(() => visibleMessages.value.filter(canSelectMessage));
const deletionHasUndo = computed(() => visibleMessages.value.some((message) =>
  deleteIds.value?.includes(message.id) && (message.action?.status === "applied" || message.id === lastSaved.value),
));

const feed = computed<FeedDay<FeedItem>[]>(() => groupFeedByDay(visibleMessages.value));
watch([conversationView, selecting], ([inConversation, isSelecting]) => {
  if (!inConversation || isSelecting) todayExpanded.value = false;
});

const scrollToEnd = () =>
  nextTick(() => log.value?.lastElementChild?.scrollIntoView({ block: "end", behavior: "smooth" }));
watch(sendingChat, (sending) => {
  if (sending) todayExpanded.value = false;
  void scrollToEnd();
}, { flush: "post" });

let loadSeq = 0;

async function loadCloudBot(earlier = false) {
  if (earlier && (managementBusy.value || !hasMore.value || !nextCursor.value)) return;
  const seq = ++loadSeq;
  if (!props.syncEnabled) {
    cloudError.value = "";
    sendChannel({ type: "SYNC_TOGGLED", enabled: false });
    return;
  }
  loadingFeed.value = true;
  if (!earlier) sendChannel({ type: "PROBE_STARTED" });
  const targetBabyId = props.profileId;
  const targetView = messageView.value;
  const targetCategory = messageCategory.value;
  const isCurrent = () => !disposed && seq === loadSeq && targetBabyId === props.profileId &&
    targetView === messageView.value && targetCategory === messageCategory.value && Boolean(props.syncEnabled);
  try {
    const status = await fetchBotStatus();
    if (!isCurrent()) return;
    const res = await fetchBotFeed(targetBabyId, {
      state: targetView,
      category: targetCategory,
      ...(earlier && nextCursor.value ? { before: nextCursor.value } : {}),
    });
    if (!isCurrent()) return;
    sendChannel({ type: "PROBE_SUCCEEDED", clientModelSupported: status.clientModelSupported === true });
    const serverIds = new Set(res.messages.map((item) => item.id));
    const inFlight = targetView === "active" && targetCategory === "all" ? cloudMessages.value.filter(
      (item) => optimisticChatIds.has(item.id) && !serverIds.has(item.id),
    ) : [];
    const merged = new Map((earlier ? cloudMessages.value : []).map((message) => [message.id, message]));
    for (const message of [...res.messages, ...inFlight]) merged.set(message.id, message);
    cloudMessages.value = [...merged.values()].sort((a, b) => a.createdMs - b.createdMs || a.id.localeCompare(b.id));
    hasMore.value = res.hasMore;
    nextCursor.value = res.nextCursor;
    cloudError.value = "";
    if (targetView === "active" && res.unread > 0) {
      const visibleIds = new Set(visibleMessages.value.map((message) => message.id));
      const ids = res.messages.filter((message) => visibleIds.has(message.id) && message.readMs === null).map((message) => message.id);
      if (ids.length) void markBotFeedRead(targetBabyId, ids).catch(() => undefined);
    }
    if (!earlier && !selecting.value) void scrollToEnd();
  } catch (err) {
    if (!isCurrent()) return;
    if (err instanceof SyncApiError && (err.status === 404 || err.status === 405)) {
      cloudError.value = "";
      sendChannel({ type: "PROBE_UNSUPPORTED" });
      return;
    }
    const reason = err instanceof Error ? err.message : "暂时连不上同步服务。";
    cloudError.value = reason;
    sendChannel({ type: "PROBE_FAILED", reason });
  } finally {
    if (isCurrent()) loadingFeed.value = false;
  }
}

watch([() => props.syncEnabled, () => props.profileId, messageView, messageCategory], ([enabled], previous) => {
  ++loadSeq;
  loadingFeed.value = false;
  hasMore.value = false;
  nextCursor.value = null;
  selecting.value = false;
  selectedIds.value = new Set();
  deleteIds.value = undefined;
  managementInfo.value = "";
  reportPickerOpen.value = false;
  if (previous && (previous[2] !== messageView.value || previous[3] !== messageCategory.value)) cloudMessages.value = [];
  sendChannel({ type: "SYNC_TOGGLED", enabled: Boolean(enabled) });
  void loadCloudBot();
});

watch(visibleMessages, () => {
  const available = new Set(selectableMessages.value.map((message) => message.id));
  selectedIds.value = new Set([...selectedIds.value].filter((id) => available.has(id)));
});

function reloadWhenVisible() {
  if (!document.hidden && props.syncEnabled && !managementBusy.value && !selecting.value && !deleteIds.value)
    void loadCloudBot();
}

onMounted(() => {
  document.addEventListener("visibilitychange", reloadWhenVisible);
  window.addEventListener("online", reloadWhenVisible);
  if (props.syncEnabled) void loadCloudBot();
  else if (messages.value.length) scrollToEnd();
});

onBeforeUnmount(() => {
  dockObserver.disconnect();
  document.removeEventListener("visibilitychange", reloadWhenVisible);
  window.removeEventListener("online", reloadWhenVisible);
  disposed = true;
  ++loadSeq;
});

function finishSelection() {
  selecting.value = false;
  selectedIds.value = new Set();
}

function startSelection() {
  if (managementBusy.value || !canManageMessages.value) return;
  todayExpanded.value = false;
  selecting.value = true;
  reportPickerOpen.value = false;
  managementInfo.value = "";
}

function toggleSelection(message: FeedItem) {
  if (managementBusy.value || !canManageMessages.value || !canSelectMessage(message)) return;
  const next = new Set(selectedIds.value);
  if (next.has(message.id)) next.delete(message.id);
  else if (next.size < MAX_MESSAGE_BATCH) next.add(message.id);
  else managementInfo.value = `每次最多选择 ${MAX_MESSAGE_BATCH} 条消息。`;
  selectedIds.value = next;
}

function selectLoaded() {
  if (managementBusy.value || !canManageMessages.value) return;
  selectedIds.value = new Set(selectableMessages.value.slice(0, MAX_MESSAGE_BATCH).map((message) => message.id));
  managementInfo.value = selectableMessages.value.length > MAX_MESSAGE_BATCH
    ? `已选择已加载消息中的前 ${MAX_MESSAGE_BATCH} 条，请分批整理。`
    : "只选择了当前已加载且可整理的消息。";
}

function requestMessageOperation(ids: string[], operation: MessageOperation) {
  if (managementBusy.value || !canManageMessages.value || !ids.length) return;
  if (operation === "delete") {
    cloudError.value = "";
    deleteIds.value = [...ids];
  }
  else void manageMessages(ids, operation);
}

async function manageMessages(ids: string[], operation: MessageOperation) {
  if (managementBusy.value || !canManageMessages.value || !ids.length) return;
  const available = new Set(selectableMessages.value.map((message) => message.id));
  if (ids.length > MAX_MESSAGE_BATCH || ids.some((id) => !available.has(id))) {
    cloudError.value = "所选消息已变化，请重新选择；待确认草稿需要先处理。";
    return;
  }
  const targetBabyId = props.profileId;
  const seq = ++loadSeq;
  loadingFeed.value = false;
  activity.value = { kind: "managing_messages", operation };
  cloudError.value = "";
  managementInfo.value = "";
  try {
    if (cloudMode.value) {
      await manageBotMessagesApi(targetBabyId, ids, operation);
      if (disposed || seq !== loadSeq || targetBabyId !== props.profileId) return;
      const affected = new Set(ids);
      cloudMessages.value = cloudMessages.value.filter((message) => !affected.has(message.id));
      hasMore.value = false;
      nextCursor.value = null;
    } else {
      const updated = applyLocalMessageOperation({ messages: messages.value, turns }, ids, operation);
      if (!writeAgentChat(targetBabyId, updated)) throw new Error("本机消息整理未能保存，原消息仍然保留，请重试。");
      turns.splice(0, turns.length, ...updated.turns);
      messages.value = updated.messages;
      if (operation === "delete" && lastSaved.value && ids.includes(lastSaved.value)) lastSaved.value = undefined;
    }
    deleteIds.value = undefined;
    finishSelection();
    const label = operation === "archive" ? "归档" : operation === "restore" ? "恢复" : "删除";
    managementInfo.value = `已${label} ${ids.length} 条消息，照护记录和长期记忆未受影响。`;
    if (cloudMode.value) await loadCloudBot();
  } catch (error) {
    if (!disposed && targetBabyId === props.profileId) {
      cloudError.value = error instanceof Error ? error.message : "整理失败，消息仍然保留，请重试。";
    }
  } finally {
    if (!disposed && targetBabyId === props.profileId) activity.value = { kind: "idle" };
  }
}

function returnToConversation() {
  messageView.value = "active";
  messageCategory.value = "all";
  finishSelection();
}

function push(message: AgentMessageInput) {
  const id = createId();
  messages.value.push({ ...message, id, at: localDateTime() } as Message);
  void scrollToEnd();
  return id;
}

function updateLocalMessage(id: string, transform: (message: Message) => Message) {
  messages.value = messages.value.map((m) => (m.id === id ? transform(m) : m));
}

async function ask(text: string, edit = false) {
  activity.value = { kind: "sending_chat" };
  try {
    const result = await askRecords(text, {
      entries: props.entries,
      ageMonths: props.ageMonths,
      babyName: props.babyName,
      history: turns,
      edit,
    });
    if (result.usedAi || result.local) turns.push({ question: text, answer: result.text });
    const cards = result.cards.map((card) => ("entry" in card ? entryCard(card.entry, card.summary) : card));
    const note = result.local
      ? "本机直接算的，没有调用模型。"
      : !result.usedAi
        ? "固定回复，没有调用模型。"
        : [
            ...result.looked,
            result.degraded ? "当前模型不支持查逐条记录，只发了按天汇总" : "",
          ]
            .filter(Boolean)
            .join("；");
    if (result.proposal) {
      push({
        kind: "proposal",
        from: "agent",
        text: result.text,
        cards,
        proposal: result.proposal,
        note,
      });
    } else {
      push({
        kind: "reply",
        from: "agent",
        text: result.text,
        cards,
        note,
      });
    }
  } catch (cause) {
    push({ kind: "error", from: "agent", text: aiErrorMessage(cause), toClassic: true });
  } finally {
    activity.value = { kind: "idle" };
  }
}

const recovery = ref<{ text: string; requests: { requestId: string }[] }>();

async function checkRecovery(text: string) {
  const babyId = props.profileId;
  if (!window.isSecureContext && !props.syncEnabled) return false;
  try {
    const requests = await getBotChatRecoveries(babyId, text);
    if (disposed || babyId !== props.profileId) return true;
    if (!requests.length) return false;
    recovery.value = { text, requests };
    return true;
  } catch (error) {
    cloudError.value = error instanceof Error ? error.message : "请核实云端记录。";
    return true;
  }
}

async function record(text: string, drafts: VoiceDraft[]) {
  if (!canDirectSaveVoice(drafts, "local")) {
    push({ kind: "reply", from: "agent", text: "这条需要你核对一下再保存，已经打开确认窗口。" });
    emit("voice", text);
    return;
  }
  activity.value = { kind: "sending_chat" };
  try {
    if (await checkRecovery(text)) {
      input.value = text;
      return;
    }
    if (await props.save(drafts, createId()))
      lastSaved.value = push({
        kind: "reply",
        from: "agent",
        text: "已记下",
        cards: drafts.map((draft) => careCard(draft, draft.capturedAt)),
      });
    else push({ kind: "error", from: "agent", text: "这次没能保存，请再试一次。" });
  } finally {
    activity.value = { kind: "idle" };
  }
}

function undo(message: FeedItem) {
  if (!props.recent) return;
  emit("undo", props.recent.id);
  lastSaved.value = undefined;
  updateLocalMessage(message.id, undoSavedMessage);
}

async function confirmEdit(message: FeedItem) {
  const proposal = message.proposal;
  if (!proposal) return;
  activity.value = { kind: "resolving_action", actionId: message.id, op: "confirm" };
  try {
    if (!(await props.applyEdit(proposal))) {
      push({ kind: "error", from: "agent", text: "这次没能保存修改，请再试一次。" });
      return;
    }
    const nextCards = [careCard(proposal.draft.care!, proposal.draft.capturedAt)];
    updateLocalMessage(message.id, (target) => confirmProposalMessage(target, nextCards));
    lastSaved.value = message.id;
  } finally {
    activity.value = { kind: "idle" };
  }
}

function cancelEdit(message: Pick<FeedItem, "id">) {
  updateLocalMessage(message.id, (target) => cancelProposalMessage(target));
}

async function submitCloud(text: string, options: { requestId?: string; newOperation?: boolean } = {}) {
  const targetBabyId = props.profileId;
  ++loadSeq;
  loadingFeed.value = false;
  activity.value = { kind: "sending_chat" };
  cloudError.value = "";
  const optimisticId = createId();
  optimisticChatIds.add(optimisticId);
  cloudMessages.value.push({
    id: optimisticId,
    babyId: props.profileId,
    role: "user",
    content: text,
    cards: [],
    actionId: null,
    source: "chat",
    meta: {},
    createdMs: Date.now(),
    readMs: Date.now(),
  });
  void scrollToEnd();
  try {
    const res = await sendBotChat(targetBabyId, text, { ...options, requireChoice: true });
    if (disposed || targetBabyId !== props.profileId) return;
    if (recovery.value?.text === text) recovery.value = undefined;
    optimisticChatIds.delete(optimisticId);
    if (channel.value.mode === "cloud_degraded") {
      sendChannel({ type: "PROBE_SUCCEEDED", clientModelSupported: channel.value.clientModelSupported });
    }
    const confirmed = [res.userMessage, res.assistantMessage];
    const replacedIds = new Set([optimisticId, ...confirmed.map((message) => message.id)]);
    cloudMessages.value = [
      ...cloudMessages.value.filter((message) => !replacedIds.has(message.id)),
      ...confirmed,
    ].sort((a, b) => a.createdMs - b.createdMs);
    if (res.syncNow !== null) {
      try {
        await props.onPullSync?.();
      } catch {
        cloudError.value = "云端已处理，本机同步暂时失败。";
      }
    }
    void scrollToEnd();
  } catch (err) {
    if (disposed || targetBabyId !== props.profileId) return;
    optimisticChatIds.delete(optimisticId);
    cloudMessages.value = cloudMessages.value.filter((m) => m.id !== optimisticId);
    const outcome = classifyBotChatError(err);
    if (outcome === "not_sent" && !options.requestId && !options.newOperation) {
      const intent = classifyHomeInput(text);
      if (intent.kind === "record" && canDirectSaveVoice(intent.drafts, "local") && !await checkRecovery(text)) {
        const savedOffline = await props.save(intent.drafts, createId());
        if (savedOffline) {
          const reason = "当前连不上同步服务，已先记在本机，恢复连接后会自动同步。";
          cloudError.value = reason;
          sendChannel({ type: "PROBE_FAILED", reason });
          return;
        }
      }
    }
    if (!input.value.trim()) input.value = text;
    const reason = err instanceof Error ? err.message : "发送失败，请重试。";
    cloudError.value = reason;
    if (outcome === "unknown") {
      await checkRecovery(text);
      sendChannel({ type: "PROBE_FAILED", reason });
    }
  } finally {
    activity.value = { kind: "idle" };
  }
}

async function resolveRecovery(requestId?: string) {
  if (!recovery.value || !cloudMode.value || busy.value) return;
  const { text } = recovery.value;
  recovery.value = undefined;
  if (input.value.trim() === text) input.value = "";
  await submitCloud(text, requestId ? { requestId } : { newOperation: true });
}

async function updateNotice(item: FeedItem, refresh: boolean) {
  if (managementBusy.value || selecting.value) return;
  const babyId = props.profileId;
  const seq = ++loadSeq;
  loadingFeed.value = true;
  cloudError.value = "";
  try {
    const result = refresh ? await refreshReportApi(babyId, item.id) : await resolveReminder(babyId, item.id);
    if (disposed || seq !== loadSeq || babyId !== props.profileId) return;
    if (refresh) {
      returnToConversation();
      await nextTick();
      if (seq === loadSeq) await loadCloudBot();
    } else {
      cloudMessages.value = cloudMessages.value.map(message => message.id === item.id ? { ...message, processedMs: result.message.processedMs } : message);
    }
  } catch (error) {
    if (!disposed && seq === loadSeq) cloudError.value = error instanceof Error ? error.message : "操作失败，请刷新重试。";
  } finally {
    if (seq === loadSeq) loadingFeed.value = false;
  }
}

async function requestReport() {
  if (managementBusy.value || !cloudMode.value || selecting.value) return;
  returnToConversation();
  await nextTick();
  reportPickerOpen.value = false;
  await submitCloud(reportRequest.value);
}

const correctedTimes = ref<Record<string, string>>({});

async function handleCloudAction(action: BotAction, op: "confirm" | "cancel" | "undo") {
  if (busy.value || !allowBusinessActions.value || action.babyId !== props.profileId) return;
  ++loadSeq;
  loadingFeed.value = false;
  activity.value = { kind: "resolving_action", actionId: action.id, op };
  cloudError.value = "";
  try {
    const times = action.timePrompts && Object.fromEntries(
      action.timePrompts.map(field => [field.id, correctedTimes.value[field.id]]),
    );
    const res =
      op === "confirm"
        ? await confirmBotActionApi(action.id, action.babyId, times)
        : op === "cancel"
          ? await cancelBotActionApi(action.id, action.babyId)
          : await undoBotActionApi(action.id, action.babyId);
    if (disposed || props.profileId !== action.babyId) return;
    for (const field of action.timePrompts ?? []) delete correctedTimes.value[field.id];
    cloudMessages.value = cloudMessages.value.map((msg) => {
      if (msg.actionId !== action.id) return msg;
      if (res.message) return res.message;
      return { ...msg, action: res.action };
    });
    if (res.syncNow !== null) {
      try {
        await props.onPullSync?.();
      } catch {
        cloudError.value = "云端已处理，本机同步暂时失败。";
      }
    }
  } catch (err) {
    if (!disposed && action.babyId === props.profileId)
      cloudError.value = err instanceof Error ? err.message : "操作失败。";
  } finally {
    activity.value = { kind: "idle" };
  }
}

function removeMemoryFromMessages(memoryId: string) {
  cloudMessages.value = cloudMessages.value.map((msg) => {
    if (!msg.meta?.savedMemories?.some((mem) => mem.id === memoryId)) return msg;
    return {
      ...msg,
      cards: msg.cards.filter((card) => card.kind !== "memory"),
      meta: {
        ...msg.meta,
        savedMemories: msg.meta.savedMemories.filter((mem) => mem.id !== memoryId),
      },
    };
  });
}

async function undoCloudMemory(memoryId: string) {
  if (busy.value || !allowBusinessActions.value) return;
  ++loadSeq;
  loadingFeed.value = false;
  activity.value = { kind: "revoking_memory", memoryId };
  try {
    await deleteBotMemoryApi(memoryId);
    removeMemoryFromMessages(memoryId);
  } catch (err) {
    if (err instanceof SyncApiError && err.status === 404) {
      removeMemoryFromMessages(memoryId);
    } else {
      cloudError.value = err instanceof Error ? err.message : "撤回记忆失败。";
    }
  } finally {
    activity.value = { kind: "idle" };
  }
}

function askAboutProactive(item: FeedItem) {
  returnToConversation();
  input.value = `关于刚才的提醒「${item.text.slice(0, 30)}」，`;
}

async function submit() {
  const text = input.value.trim();
  if (!text || busy.value || selecting.value || !conversationView.value) return;
  input.value = "";
  if (cloudMode.value) {
    await submitCloud(text);
    return;
  }
  messages.value = messages.value.map((m) => {
    if (m.kind === "proposal") return cancelProposalMessage(m);
    if (m.kind === "choice") return resolveChoiceMessage(m);
    return m;
  });
  push({ kind: "parent", from: "parent", text });
  const intent = classifyHomeInput(text);
  if (intent.kind === "ask") await ask(text);
  else if (intent.kind === "record") await record(text, intent.drafts);
  else if (intent.kind === "edit") await ask(text, true);
  else if (intent.kind === "remove")
    push({
      kind: "reply",
      from: "agent",
      text: "不能用对话删除记录。今天的记录点「今日记录」里的卡片，在详情里删除；更早的在经典模式的时间轴里。",
      toClassic: true,
    });
  else push({ kind: "choice", from: "agent", text: "这句是要记下来，还是想问记录？", choiceFor: text });
}

function choose(message: FeedItem, action: "record" | "ask") {
  const text = message.choiceFor;
  if (!text) return;
  updateLocalMessage(message.id, resolveChoiceMessage);
  if (action === "record") emit("voice", text);
  else void ask(text);
}
</script>

<template>
  <section
    class="agent-home"
    aria-label="助手"
    :data-agent-mode="channel.mode"
    :data-agent-activity="activity.kind"
    :class="{ 'today-expanded': todayExpanded }"
    :style="{ '--agent-dock-height': `${dockHeight}px` }"
  >
    <div v-if="cloudMode" class="cloud-toolbar">
      <span class="cloud-badge">
        Personal Agent ·
        {{
          channel.mode === "cloud_degraded"
            ? "离线暂存模式"
            : usingClientModel
              ? "使用本机配置的模型"
              : "规则模式"
        }}
      </span>
      <div class="cloud-tools">
        <button
          class="button button-ghost small"
          type="button"
          :aria-expanded="reportPickerOpen"
          :disabled="managementBusy || selecting"
          @click="reportPickerOpen = !reportPickerOpen"
        >
          <FileChartColumn :size="15" />报告
        </button>
        <button class="button button-ghost small" type="button" :disabled="managementBusy || selecting" @click="memoryDialogOpen = true">
          <Brain :size="15" />记忆
        </button>
        <button class="button button-ghost small" type="button" :disabled="managementBusy || selecting" @click="rulesDialogOpen = true">
          <Bell :size="15" />提醒
        </button>
        <button class="icon-button" type="button" aria-label="刷新云端对话" :disabled="managementBusy || selecting" @click="loadCloudBot()">
          <RefreshCw :size="15" />
        </button>
      </div>
    </div>
    <MessageManagementBar
      v-if="!probingCloud"
      :view="messageView"
      :category="messageCategory"
      :selecting="selecting"
      :selected-count="selectedIds.size"
      :selectable-count="selectableMessages.length"
      :busy="managementBusy"
      :can-manage="canManageMessages"
      @view="messageView = $event"
      @category="messageCategory = $event"
      @start="startSelection"
      @cancel="finishSelection"
      @select-loaded="selectLoaded"
      @clear="selectedIds = new Set()"
      @operation="requestMessageOperation([...selectedIds], $event)"
    />
    <p v-if="cloudMode && !canManageMessages" class="message-management-note">当前离线，刷新连接后才能整理家庭共享消息。</p>
    <form v-if="cloudMode && reportPickerOpen" class="report-picker" @submit.prevent="requestReport">
      <label>
        <span>选择报告周期</span>
        <select v-model="reportRequest">
          <option>今日日报</option>
          <option>昨日日报</option>
          <option>本周周报</option>
          <option>上周周报</option>
          <option>本月月报</option>
          <option>上月月报</option>
        </select>
      </label>
      <button class="button button-secondary" type="submit" :disabled="managementBusy || selecting">生成报告</button>
      <small>按自然周、自然月汇总已同步的记录，当前周期统计至生成时刻。无需调用模型。</small>
    </form>
    <p v-if="cloudError" class="form-error" role="alert">{{ cloudError }}</p>
    <div v-if="recovery && conversationView && !selecting" class="recovery-panel" role="status">
      <strong>待核实 · 云端可能已经保存</strong>
      <p>{{ recovery.text }}</p>
      <div v-if="cloudMode" class="agent-actions">
        <button v-for="(pending, index) in recovery.requests" :key="pending.requestId" class="button button-secondary small"
          type="button" :disabled="busy" @click="resolveRecovery(pending.requestId)">
          重试原消息{{ recovery.requests.length > 1 ? ` ${index + 1}` : "" }}
        </button>
        <button class="button button-ghost small" type="button" :disabled="busy" @click="resolveRecovery()">这是另一次，单独记录</button>
      </div>
      <small v-else>请恢复同步后重试这条消息。</small>
    </div>
    <p v-if="managementInfo" class="message-management-note" role="status">{{ managementInfo }}</p>
    <p v-if="loadingFeed" class="message-management-note" role="status">正在读取消息…</p>
    <div ref="log" class="agent-log" role="log" aria-live="polite">
      <p v-if="probingCloud" class="agent-empty">正在连接同步助手…</p>
      <p v-else-if="!loadingFeed && !visibleMessages.length && !conversationView" class="agent-empty">
        {{ messageView === "archived" ? "这个分类里还没有已归档消息。" : "这个分类里还没有消息。" }}
      </p>
      <p v-else-if="!cloudMode && !visibleMessages.length" class="agent-empty">
        说一句就记下，问一句就查记录。提问会把相关记录的时间和数量发给你配置的模型，不发备注、原话、姓名和照片；不给医疗建议。对话只留在这台设备上，可以随时清空。
      </p>
      <p v-else-if="cloudMode && !loadingFeed && !visibleMessages.length" class="agent-empty">
        {{ usingClientModel
          ? "可以聊日常照护、问通用问题，也可以查询和更新宝宝的记录。"
          : "当前可记账、查常用记录和保存记忆。开启「我的 → AI 辅助整理」后即可自由提问。" }}
      </p>
      <button v-if="cloudMode && hasMore" class="button button-secondary message-earlier" type="button" :disabled="managementBusy" @click="loadCloudBot(true)">
        {{ loadingFeed ? "正在读取…" : "加载更早消息" }}
      </button>
      <template v-for="group in feed" :key="group.key">
      <p v-if="group.label" class="agent-day">{{ group.label }}</p>
      <div
        v-for="message in group.items"
        :key="message.id"
        :data-message-kind="message.localKind ?? (message.proactive ? 'proactive' : message.from)"
        :class="['agent-bubble', message.from, { failed: message.failed, proactive: message.proactive }]"
      >
        <label v-if="selecting" class="message-select">
          <input
            type="checkbox"
            :checked="selectedIds.has(message.id)"
            :disabled="managementBusy || !canManageMessages || !canSelectMessage(message) || (!selectedIds.has(message.id) && selectedIds.size >= MAX_MESSAGE_BATCH)"
            @change="toggleSelection(message)"
          />
          <span>选择这条消息</span>
        </label>
        <details v-else-if="canSelectMessage(message)" class="message-menu">
          <summary class="message-menu-trigger" aria-label="整理这条消息"><MoreHorizontal :size="18" />更多</summary>
          <div class="message-menu-actions">
            <button class="button button-ghost small" type="button" :disabled="managementBusy || !canManageMessages" @click="requestMessageOperation([message.id], messageView === 'active' ? 'archive' : 'restore')">{{ messageView === "active" ? "归档消息" : "恢复消息" }}</button>
            <button class="button button-ghost small message-delete" type="button" :disabled="managementBusy || !canManageMessages" @click="requestMessageOperation([message.id], 'delete')">删除消息</button>
          </div>
        </details>
        <small v-if="message.proposal || message.action?.status === 'pending'" class="message-management-note">先确认或取消这条草稿，之后才能整理。</small>
        <span v-if="message.proactive" class="proactive-tag">主动提醒</span>
        <p :class="{ 'long-clamped': isCollapsed(message) }">{{ message.text }}</p>
        <button
          v-if="isLongText(message)"
          class="button button-ghost small agent-more"
          type="button"
          @click="toggleExpanded(message.id)"
        >
          {{ isCollapsed(message) ? "展开全文" : "收起" }}
        </button>
        <ul v-if="message.cards?.length" class="agent-cards">
          <li v-for="(card, index) in message.cards" :key="index">
            <component
              :is="!selecting && entryOf(card) ? 'button' : 'div'"
              class="agent-card"
              :type="!selecting && entryOf(card) ? 'button' : undefined"
              :data-care="card.kind"
              @click="!selecting && entryOf(card) && emit('open', entryOf(card)!)"
            >
              <component :is="ICONS[card.kind]" :size="18" aria-hidden="true" />
              <span v-if="card.kind === 'stat' && card.detail">
                <strong>{{ card.detail }}</strong>
                <small>{{ card.title }}</small>
              </span>
              <span v-else>
                <strong>{{ card.title }}</strong>
                <small v-if="card.detail">{{ card.detail }}</small>
              </span>
            </component>
          </li>
        </ul>
        <small v-if="message.note">{{ message.note }}</small>
        <dl v-if="message.action?.status === 'pending' && message.action.actionKind === 'update'" class="agent-diff">
          <dt>原来</dt>
          <dd>{{ message.action.beforeSummary }}</dd>
          <dt>改为</dt>
          <dd>{{ message.action.afterSummary }}</dd>
        </dl>
        <div v-if="allowBusinessActions && message.action?.status === 'pending'" class="agent-actions">
          <label v-for="field in message.action.timePrompts" :key="field.id" class="agent-time-field">
            {{ field.hint }} · 补填发生时间
            <input v-model="correctedTimes[field.id]" type="datetime-local" :max="localDateTime()" :disabled="busy" required />
          </label>
          <button
            class="button button-primary small"
            type="button"
            :disabled="busy || message.action.timePrompts?.some(field => !correctedTimes[field.id])"
            @click="handleCloudAction(message.action!, 'confirm')"
          >
            {{ message.action.actionKind === 'delete' ? '确认删除' : '确认保存' }}
          </button>
          <button
            class="button button-secondary small"
            type="button"
            :disabled="busy"
            @click="handleCloudAction(message.action!, 'cancel')"
          >
            取消
          </button>
        </div>
        <div v-else-if="allowBusinessActions && message.action?.status === 'applied'" class="agent-actions">
          <button
            class="button button-secondary small"
            type="button"
            :disabled="busy"
            @click="handleCloudAction(message.action!, 'undo')"
          >
            撤销
          </button>
        </div>
        <div v-if="allowBusinessActions && message.savedMemories?.length" class="agent-actions">
          <button
            v-for="mem in message.savedMemories"
            :key="mem.id"
            class="button button-secondary small"
            type="button"
            :disabled="busy"
            @click="undoCloudMemory(mem.id)"
          >
            撤回记忆
          </button>
          <button class="button button-ghost small" type="button" @click="memoryDialogOpen = true">
            管理记忆
          </button>
        </div>
        <div v-if="!selecting && message.proactive" class="agent-actions">
          <small v-if="message.processedMs">家人已处理 · {{ datedTime(localDateTime(new Date(message.processedMs))) }}</small>
          <button v-else-if="allowBusinessActions" class="button button-secondary small" type="button" :disabled="managementBusy" @click="updateNotice(message, false)">
            标为已处理
          </button>
          <button class="button button-secondary small" type="button" @click="askAboutProactive(message)">
            针对这条追问
          </button>
        </div>
        <small v-if="message.report">统计截至 {{ localDateTime(new Date(message.report.generatedAt)).replace("T", " ") }}{{ message.reportChanged ? " · 此期间的记录已更新" : "" }}</small>
        <div v-if="!selecting && message.report" class="agent-actions">
          <button v-if="message.reportChanged" class="button button-secondary small" type="button" :disabled="managementBusy" @click="updateNotice(message, true)">生成新版</button>
          <button class="button button-secondary small" type="button" @click="selectedReport = message.report">
            <Share2 :size="15" />分享卡片
          </button>
        </div>
        <dl v-if="message.proposal" class="agent-diff">
          <dt>原来</dt>
          <dd>{{ message.proposal.before }}</dd>
          <dt>改为</dt>
          <dd>{{ message.proposal.after }}</dd>
        </dl>
        <div v-if="allowBusinessActions && message.proposal" class="agent-actions">
          <button class="button button-primary small" type="button" :disabled="busy" @click="confirmEdit(message)">确认修改</button>
          <button class="button button-secondary small" type="button" :disabled="busy" @click="cancelEdit(message)">取消</button>
        </div>
        <div v-if="allowBusinessActions && message.choiceFor" class="agent-actions">
          <button class="button button-secondary small" type="button" @click="choose(message, 'record')">记下来</button>
          <button class="button button-secondary small" type="button" @click="choose(message, 'ask')">问一问</button>
        </div>
        <div v-if="allowBusinessActions && !cloudMode && recent && message.id === lastSaved" class="agent-actions">
          <button class="button button-secondary small" type="button" @click="undo(message)">撤销</button>
          <button class="button button-secondary small" type="button" @click="emit('edit', recent.id)">修改</button>
        </div>
        <div v-if="!selecting && message.toClassic" class="agent-actions">
          <button class="button button-secondary small" type="button" @click="emit('classic')">切回经典模式</button>
        </div>
        <div class="agent-message-time">
          <time v-if="message.at" :datetime="message.at">{{ message.at.replace("T", " ") }}</time>
          <span v-else>时间未记录</span>
        </div>
      </div>
      </template>
      <p v-if="sendingChat" class="agent-bubble agent pending">正在思考与处理…</p>
    </div>
    <div v-if="conversationView && !selecting" ref="dock" class="agent-dock">
      <section v-if="todayCards.length" class="today-drawer" :class="{ expanded: todayExpanded }">
        <button
          class="today-summary"
          type="button"
          aria-controls="today-records-panel"
          :aria-expanded="todayExpanded"
          @click="todayExpanded = !todayExpanded"
        >
          <span class="today-summary-copy">
            <strong>今日记录</strong>
            <span>{{ todayCards.length }} 条<span v-if="latestTodayCard"> · 最近 {{ latestTodayCard.title }}</span></span>
          </span>
          <ChevronUp v-if="todayExpanded" :size="18" aria-hidden="true" />
          <ChevronDown v-else :size="18" aria-hidden="true" />
        </button>
        <div v-show="todayExpanded" id="today-records-panel" class="today-panel" aria-label="今天的照护记录">
          <ul class="agent-cards today-cards">
            <li v-for="card in recentTodayCards" :key="card.entryId">
              <button
                class="agent-card"
                type="button"
                :data-care="card.kind"
                @click="openTodayCard(card)"
              >
                <component :is="ICONS[card.kind]" :size="18" aria-hidden="true" />
                <span><strong>{{ card.title }}</strong></span>
              </button>
            </li>
          </ul>
        </div>
      </section>
      <form class="agent-input" @submit.prevent="submit()">
        <input
          v-model="input"
          :maxlength="cloudMode ? BOT_CHAT_MAX_LENGTH : 400"
          enterkeyhint="send"
          :placeholder="usingClientModel ? '输入问题或记录' : '说一句、问一句，或说「记住：…」'"
          aria-label="记录或提问"
        />
        <button class="agent-icon" type="button" aria-label="语音记录" @click="emit('voice')">
          <Mic :size="20" aria-hidden="true" />
        </button>
        <button class="agent-icon send" type="submit" aria-label="发送" :disabled="!input.trim() || busy">
          <SendHorizontal :size="20" aria-hidden="true" />
        </button>
      </form>
    </div>
    <div v-else class="message-return">
      <p>{{ selecting ? "整理期间暂停对话和记录操作。" : "当前正在查看筛选后的消息。" }}</p>
      <button class="button button-secondary" type="button" :disabled="managementBusy" @click="returnToConversation">返回当前全部消息，继续对话</button>
    </div>
    <BotMemoryDialog
      v-if="memoryDialogOpen"
      :baby-id="profileId"
      :baby-name="babyName"
      @close="memoryDialogOpen = false"
    />
    <BotRulesDialog
      v-if="rulesDialogOpen"
      :baby-id="profileId"
      @close="rulesDialogOpen = false"
      @updated="loadCloudBot()"
    />
    <ReportShareDialog v-if="selectedReport" :report="selectedReport" @close="selectedReport = undefined" />
    <MessageDeleteDialog
      v-if="deleteIds?.length"
      :count="deleteIds.length"
      :cloud="cloudMode"
      :has-undo="deletionHasUndo"
      :error="cloudError"
      :busy="activity.kind === 'managing_messages'"
      @close="deleteIds = undefined"
      @confirm="manageMessages(deleteIds!, 'delete')"
    />
  </section>
</template>

<style scoped>
.agent-home {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  min-width: 0;
}
.cloud-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.cloud-badge {
  color: var(--muted);
  font-size: var(--font-xs);
}
.cloud-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.cloud-tools .button,
.cloud-tools .icon-button {
  min-height: 44px;
}
.report-picker {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
}
.report-picker label {
  display: grid;
  gap: 4px;
  color: var(--muted);
  font-size: var(--font-xs);
}
.report-picker select {
  width: 100%;
  min-height: 44px;
  padding: 8px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  color: var(--ink);
  font-size: 16px;
}
.report-picker small {
  grid-column: 1 / -1;
  color: var(--muted);
  font-size: var(--font-xs);
  line-height: 1.7;
}
.agent-log {
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  gap: 10px;
  min-height: 40vh;
}
.agent-log > * {
  scroll-margin-bottom: calc(132px + env(safe-area-inset-bottom));
}
.agent-home.today-expanded .agent-log > * {
  scroll-margin-bottom: calc(var(--agent-dock-height, 160px) + 24px + env(safe-area-inset-bottom));
}
.agent-empty {
  margin: 0;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.8;
}
.agent-day {
  align-self: center;
  margin: 2px 0 -2px;
  color: var(--muted);
  font-size: var(--font-xs);
}
.message-earlier { align-self: center; }
.message-management-note {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.7;
  overflow-wrap: anywhere;
}
.message-select {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  margin-bottom: 6px;
  font-size: 13px;
  color: var(--muted);
  cursor: pointer;
}
.message-select input { width: 20px; height: 20px; accent-color: var(--accent); }
.message-menu { margin: -4px -5px 4px; }
.message-menu-trigger {
  display: flex;
  align-items: center;
  justify-content: end;
  gap: 6px;
  min-height: 44px;
  padding: 6px;
  color: var(--muted);
  font-size: 12px;
  cursor: pointer;
  list-style: none;
}
.message-menu-trigger::-webkit-details-marker { display: none; }
.message-menu-trigger:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; border-radius: 8px; }
.message-menu-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.message-menu-actions .message-delete { color: var(--danger); }
.message-return { display: grid; gap: 8px; justify-items: start; }
.message-return p { margin: 0; color: var(--muted); font-size: 13px; line-height: 1.7; }
.agent-bubble {
  max-width: 88%;
  margin: 0;
  padding: 9px 13px;
  border-radius: 16px;
  background: var(--surface);
  font-size: 14px;
  line-height: 1.7;
}
.agent-bubble.agent {
  align-self: flex-start;
}
.agent-bubble.proactive {
  border: 1px solid var(--sticker-border);
}
.proactive-tag {
  display: inline-block;
  margin-bottom: 4px;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--tint);
  color: var(--accent);
  font-size: var(--font-xs);
  font-weight: 600;
}
.agent-bubble p {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.agent-bubble p.long-clamped {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 6;
  overflow: hidden;
}
.agent-more {
  margin-top: 2px;
  color: var(--accent);
}
.agent-bubble.parent {
  align-self: flex-end;
  background: var(--tint);
}
.agent-bubble.failed {
  color: var(--danger);
}
.agent-bubble.pending {
  color: var(--muted);
}
.agent-bubble > small {
  display: block;
  margin-top: 4px;
  color: var(--muted);
  font-size: var(--font-xs);
}
.agent-message-time {
  margin-top: 6px;
  color: var(--muted);
  font-size: var(--font-xs);
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.agent-cards {
  display: grid;
  gap: 6px;
  margin: 8px 0 2px;
  padding: 0;
  list-style: none;
}
.agent-card {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 44px;
  padding: 6px 12px;
  border: 0;
  border-radius: 12px;
  background: var(--tint);
  color: var(--ink);
  font: inherit;
  text-align: left;
}
button.agent-card {
  cursor: pointer;
}
.agent-card svg {
  flex: none;
}
.agent-card span {
  display: grid;
  min-width: 0;
  overflow-wrap: anywhere;
}
.agent-card strong {
  font-weight: 600;
}
.agent-card small {
  font-size: var(--font-xs);
  opacity: 0.8;
}
.agent-card[data-care="feeding"] { background: var(--care-feeding-bg); color: var(--care-feeding-ink); }
.agent-card[data-care="sleep"] { background: var(--care-sleep-bg); color: var(--care-sleep-ink); }
.agent-card[data-care="diaper"] { background: var(--care-diaper-bg); color: var(--care-diaper-ink); }
.agent-card[data-care="temperature"] { background: var(--care-temperature-bg); color: var(--care-temperature-ink); }
.agent-card[data-care="medicine"] { background: var(--care-medicine-bg); color: var(--care-medicine-ink); }
.agent-diff {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 4px 10px;
  margin: 8px 0 0;
  padding: 8px 12px;
  border-radius: 12px;
  background: var(--tint);
}
.agent-diff dt {
  color: var(--muted);
}
.agent-diff dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.agent-diff dd:last-child {
  font-weight: 600;
}
.agent-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}
.recovery-panel {
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 12px;
  overflow-wrap: anywhere;
}
.recovery-panel p {
  max-height: 5em;
  overflow-y: auto;
  margin: 4px 0;
}
.agent-time-field {
  display: grid;
  gap: 6px;
  flex-basis: 100%;
  min-width: 0;
  overflow-wrap: anywhere;
}
.agent-time-field input {
  width: 100%;
  min-width: 0;
  min-height: 44px;
}
.agent-actions .button {
  min-height: 44px;
}
.agent-dock {
  position: sticky;
  bottom: 12px;
  z-index: 5;
  display: grid;
  gap: 8px;
  min-width: 0;
}
.agent-input {
  display: flex;
  gap: 8px;
  padding: 8px;
  border: 2px solid var(--sticker-border);
  border-radius: 28px;
  background: var(--surface);
  box-shadow: 3px 3px 0 var(--sticker-shadow);
}
.today-drawer {
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--surface);
  box-shadow: 2px 2px 0 var(--sticker-shadow);
}
.today-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-height: 48px;
  padding: 6px 14px;
  border: 0;
  background: transparent;
  color: var(--ink);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.today-summary:focus-visible {
  outline: 3px solid var(--accent);
  outline-offset: -3px;
}
.today-summary-copy {
  display: grid;
  gap: 1px;
  min-width: 0;
  font-size: var(--font-xs);
}
.today-summary-copy strong {
  font-size: 13px;
}
.today-summary-copy > span {
  overflow: hidden;
  color: var(--muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.today-summary > svg {
  flex: none;
  color: var(--accent);
}
.today-panel {
  max-height: min(44vh, 340px);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0 8px 8px;
  border-top: 1px solid var(--line);
}
.today-cards {
  margin-top: 8px;
}
.agent-input:focus-within {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.agent-input input:focus-visible {
  outline: none;
}
.agent-input input {
  flex: 1;
  min-width: 0;
  min-height: 44px;
  padding: 0 12px;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 16px;
}
.agent-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 44px;
  height: 44px;
  border: 0;
  border-radius: 50%;
  background: var(--tint);
  color: var(--ink);
  cursor: pointer;
}
.agent-icon.send:disabled {
  opacity: 0.45;
}
@media (max-width: 760px) {
  .agent-home {
    padding-bottom: calc(var(--agent-dock-height, 64px) + 20px);
  }
  .agent-log > * {
    scroll-margin-bottom: calc(var(--agent-dock-height, 64px) + 104px + env(safe-area-inset-bottom));
  }
  .agent-home.today-expanded .agent-log > * {
    scroll-margin-bottom: calc(var(--agent-dock-height, 64px) + 104px + env(safe-area-inset-bottom));
  }
  .agent-dock {
    position: fixed;
    left: 50%;
    width: calc(100% - 44px);
    max-width: 546px;
    bottom: calc(86px + env(safe-area-inset-bottom));
    transform: translateX(-50%);
  }
}
</style>
