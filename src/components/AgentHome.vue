<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch, type Component } from "vue";
import {
  Baby,
  Bell,
  BookmarkCheck,
  Brain,
  ChartColumn,
  HeartPulse,
  Mic,
  Milk,
  Moon,
  NotebookPen,
  Pill,
  RefreshCw,
  Ruler,
  SendHorizontal,
  Syringe,
  Thermometer,
} from "@lucide/vue";
import type {
  BotAction,
  BotCard,
  BotMemorySummary,
  BotMessage,
} from "../../server/bot/types";
import type { GrowthEntry } from "../types";
import type { VoiceDraft } from "../domain/care-types";
import { classifyHomeInput, type AgentCard } from "../domain/agent";
import { canDirectSaveVoice } from "../domain/voice-direct";
import { describeCare } from "../domain/care-records";
import { formatTime, localDate } from "../domain/date";
import { createId } from "../domain/id";
import { aiAvailable, aiErrorMessage } from "../lib/ai-service";
import type { EditProposal } from "../domain/agent-edit";
import { askRecords } from "../lib/ask-records";
import {
  cancelProposalMessage,
  confirmProposalMessage,
  readAgentChat,
  resolveChoiceMessage,
  undoSavedMessage,
  writeAgentChat,
  type AgentChatCard as Card,
  type AgentMessage as Message,
  type AgentMessageInput,
} from "../lib/agent-chat";
import {
  cancelBotActionApi,
  confirmBotActionApi,
  deleteBotMemoryApi,
  fetchBotFeed,
  fetchBotStatus,
  markBotFeedRead,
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
const MAX_TODAY_CARDS = 8;

const input = ref("");
const channel = ref(initialAssistantChannel(Boolean(props.syncEnabled)));
const activity = ref<AssistantActivity>({ kind: "idle" });
const cloudError = ref("");
const cloudMessages = ref<BotMessage[]>([]);
const memoryDialogOpen = ref(false);
const rulesDialogOpen = ref(false);
const optimisticChatIds = new Set<string>();

function sendChannel(event: AssistantChannelEvent) {
  channel.value = transitionAssistantChannel(channel.value, event);
}

const cloudMode = computed(() => isCloudChannelVisible(channel.value));
const probingCloud = computed(() => channel.value.mode === "probing_cloud");
const busy = computed(() => isAssistantBusy(channel.value, activity.value));
const sendingChat = computed(() => activity.value.kind === "sending_chat");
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
  action?: BotAction;
  savedMemories?: BotMemorySummary[];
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

const feed = computed<FeedItem[]>(() => {
  const todayItems: FeedItem[] = todayCards.value.length
    ? [
        {
          id: "today",
          from: "agent",
          text: `今天已记 ${todayCards.value.length} 条`,
          cards: todayCards.value.slice(-MAX_TODAY_CARDS),
          note:
            todayCards.value.length > MAX_TODAY_CARDS
              ? `更早的 ${todayCards.value.length - MAX_TODAY_CARDS} 条在经典模式的时间轴里。点一条可以查看和修改。`
              : "点一条可以查看和修改。",
        },
      ]
    : [];

  if (cloudMode.value) {
    const mapped: FeedItem[] = cloudMessages.value.map((msg) => ({
      id: msg.id,
      from: msg.role === "user" ? "parent" : "agent",
      text: msg.content,
      cards: msg.cards,
      note: msg.role === "assistant" ? toFeedNote(msg) : undefined,
      proactive: msg.source === "proactive",
      action: msg.action,
      savedMemories: msg.meta?.savedMemories,
    }));
    return [...todayItems, ...mapped];
  }
  return [...todayItems, ...messages.value.map(toLocalFeedItem)];
});

const scrollToEnd = () =>
  nextTick(() => log.value?.lastElementChild?.scrollIntoView({ block: "end", behavior: "smooth" }));
watch(sendingChat, scrollToEnd, { flush: "post" });

let loadSeq = 0;

async function loadCloudBot() {
  const seq = ++loadSeq;
  if (!props.syncEnabled) {
    cloudError.value = "";
    sendChannel({ type: "SYNC_TOGGLED", enabled: false });
    return;
  }
  sendChannel({ type: "PROBE_STARTED" });
  const targetBabyId = props.profileId;
  try {
    const status = await fetchBotStatus();
    const res = await fetchBotFeed(targetBabyId);
    if (seq !== loadSeq || targetBabyId !== props.profileId) return;
    sendChannel({ type: "PROBE_SUCCEEDED", clientModelSupported: status.clientModelSupported === true });
    const serverIds = new Set(res.messages.map((item) => item.id));
    const inFlight = cloudMessages.value.filter(
      (item) => optimisticChatIds.has(item.id) && !serverIds.has(item.id),
    );
    cloudMessages.value = [...res.messages, ...inFlight].sort((a, b) => a.createdMs - b.createdMs);
    cloudError.value = "";
    if (res.unread > 0) {
      void markBotFeedRead(targetBabyId);
    }
    void scrollToEnd();
  } catch (err) {
    if (seq !== loadSeq) return;
    if (err instanceof SyncApiError && (err.status === 404 || err.status === 405)) {
      cloudError.value = "";
      sendChannel({ type: "PROBE_UNSUPPORTED" });
      return;
    }
    const reason = err instanceof Error ? err.message : "暂时连不上同步服务。";
    cloudError.value = reason;
    sendChannel({ type: "PROBE_FAILED", reason });
  }
}

watch(() => [props.syncEnabled, props.profileId] as const, ([enabled]) => {
  sendChannel({ type: "SYNC_TOGGLED", enabled: Boolean(enabled) });
  void loadCloudBot();
});

onMounted(() => {
  if (props.syncEnabled) void loadCloudBot();
  else if (messages.value.length) scrollToEnd();
});

function clearChat() {
  messages.value = [];
  turns.length = 0;
  lastSaved.value = undefined;
}

function push(message: AgentMessageInput) {
  const id = createId();
  messages.value.push({ ...message, id } as Message);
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

async function record(text: string, drafts: VoiceDraft[]) {
  if (!canDirectSaveVoice(drafts, "local")) {
    push({ kind: "reply", from: "agent", text: "这条需要你核对一下再保存，已经打开确认窗口。" });
    emit("voice", text);
    return;
  }
  activity.value = { kind: "sending_chat" };
  try {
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

async function submitCloud(text: string) {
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
    const res = await sendBotChat(props.profileId, text);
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
    optimisticChatIds.delete(optimisticId);
    cloudMessages.value = cloudMessages.value.filter((m) => m.id !== optimisticId);
    const isOfflineFailure =
      err instanceof SyncApiError && (err.status === undefined || err.status >= 500);
    if (isOfflineFailure) {
      const intent = classifyHomeInput(text);
      if (intent.kind === "record" && canDirectSaveVoice(intent.drafts, "local")) {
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
    if (isOfflineFailure) sendChannel({ type: "PROBE_FAILED", reason });
  } finally {
    activity.value = { kind: "idle" };
  }
}

async function handleCloudAction(action: BotAction, op: "confirm" | "cancel" | "undo") {
  if (busy.value) return;
  activity.value = { kind: "resolving_action", actionId: action.id, op };
  cloudError.value = "";
  try {
    const res =
      op === "confirm"
        ? await confirmBotActionApi(action.id)
        : op === "cancel"
          ? await cancelBotActionApi(action.id)
          : await undoBotActionApi(action.id);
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
  if (busy.value) return;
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
  input.value = `关于刚才的提醒「${item.text.slice(0, 30)}」，`;
}

async function submit() {
  const text = input.value.trim();
  if (!text || busy.value) return;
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
      text: "不能用对话删除记录。今天的记录点上面的卡片，在详情里删除；更早的在经典模式的时间轴里。",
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
        <button class="button button-ghost small" type="button" @click="memoryDialogOpen = true">
          <Brain :size="15" />记忆
        </button>
        <button class="button button-ghost small" type="button" @click="rulesDialogOpen = true">
          <Bell :size="15" />提醒
        </button>
        <button class="icon-button" type="button" aria-label="刷新云端对话" :disabled="busy" @click="loadCloudBot">
          <RefreshCw :size="15" />
        </button>
      </div>
    </div>
    <p v-if="cloudError" class="form-error" role="alert">{{ cloudError }}</p>
    <div ref="log" class="agent-log" role="log" aria-live="polite">
      <p v-if="probingCloud" class="agent-empty">正在连接同步助手…</p>
      <p v-else-if="!cloudMode && !messages.length" class="agent-empty">
        说一句就记下，问一句就查记录。提问会把相关记录的时间和数量发给你配置的模型，不发备注、原话、姓名和照片；不给医疗建议。对话只留在这台设备上，可以随时清空。
      </p>
      <p v-else-if="cloudMode && !cloudMessages.length" class="agent-empty">
        这是与同步服务相连的家庭 Personal Agent：可以随时对话记录与修改、记住宝宝偏好与辅食反应，并定时发送日报和疫苗儿保提醒。不给医疗诊断与剂量建议。
      </p>
      <button
        v-else-if="!cloudMode && !probingCloud"
        class="button button-ghost small agent-clear"
        type="button"
        :disabled="busy"
        @click="clearChat"
      >
        清空对话
      </button>
      <div
        v-for="message in feed"
        :key="message.id"
        :data-message-kind="message.localKind ?? (message.proactive ? 'proactive' : message.from)"
        :class="['agent-bubble', message.from, { failed: message.failed, proactive: message.proactive }]"
      >
        <span v-if="message.proactive" class="proactive-tag">主动提醒</span>
        <p>{{ message.text }}</p>
        <ul v-if="message.cards?.length" class="agent-cards">
          <li v-for="(card, index) in message.cards" :key="index">
            <component
              :is="entryOf(card) ? 'button' : 'div'"
              class="agent-card"
              :type="entryOf(card) ? 'button' : undefined"
              :data-care="card.kind"
              @click="entryOf(card) && emit('open', entryOf(card)!)"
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
        <div v-if="message.action?.status === 'pending'" class="agent-actions">
          <button
            class="button button-primary small"
            type="button"
            :disabled="busy"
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
        <div v-else-if="message.action?.status === 'applied'" class="agent-actions">
          <button
            class="button button-secondary small"
            type="button"
            :disabled="busy"
            @click="handleCloudAction(message.action!, 'undo')"
          >
            撤销
          </button>
        </div>
        <div v-if="message.savedMemories?.length" class="agent-actions">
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
        <div v-if="message.proactive" class="agent-actions">
          <button class="button button-secondary small" type="button" @click="askAboutProactive(message)">
            针对这条追问
          </button>
        </div>
        <dl v-if="message.proposal" class="agent-diff">
          <dt>原来</dt>
          <dd>{{ message.proposal.before }}</dd>
          <dt>改为</dt>
          <dd>{{ message.proposal.after }}</dd>
        </dl>
        <div v-if="message.proposal" class="agent-actions">
          <button class="button button-primary small" type="button" :disabled="busy" @click="confirmEdit(message)">确认修改</button>
          <button class="button button-secondary small" type="button" :disabled="busy" @click="cancelEdit(message)">取消</button>
        </div>
        <div v-if="message.choiceFor" class="agent-actions">
          <button class="button button-secondary small" type="button" @click="choose(message, 'record')">记下来</button>
          <button class="button button-secondary small" type="button" @click="choose(message, 'ask')">问一问</button>
        </div>
        <div v-if="!cloudMode && recent && message.id === lastSaved" class="agent-actions">
          <button class="button button-secondary small" type="button" @click="undo(message)">撤销</button>
          <button class="button button-secondary small" type="button" @click="emit('edit', recent.id)">修改</button>
        </div>
        <div v-if="message.toClassic" class="agent-actions">
          <button class="button button-secondary small" type="button" @click="emit('classic')">切回经典模式</button>
        </div>
      </div>
      <p v-if="sendingChat" class="agent-bubble agent pending">正在思考与处理…</p>
    </div>
    <form class="agent-input" @submit.prevent="submit()">
      <input
        v-model="input"
        maxlength="400"
        enterkeyhint="send"
        placeholder="说一句、问一句，或说「记住：…」"
        aria-label="记录或提问"
      />
      <button class="agent-icon" type="button" aria-label="语音记录" @click="emit('voice')">
        <Mic :size="20" aria-hidden="true" />
      </button>
      <button class="agent-icon send" type="submit" aria-label="发送" :disabled="!input.trim() || busy">
        <SendHorizontal :size="20" aria-hidden="true" />
      </button>
    </form>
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
  align-items: center;
  gap: 4px;
}
.cloud-tools .button,
.cloud-tools .icon-button {
  min-height: 44px;
}
.agent-log {
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  gap: 10px;
  min-height: 40vh;
}
.agent-log > * {
  scroll-margin-bottom: 84px;
}
.agent-empty {
  margin: 0;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.8;
}
.agent-clear {
  align-self: center;
}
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
.agent-actions .button {
  min-height: 44px;
}
.agent-input {
  position: sticky;
  bottom: 12px;
  z-index: 5;
  display: flex;
  gap: 8px;
  padding: 8px;
  border: 2px solid var(--sticker-border);
  border-radius: 28px;
  background: var(--surface);
  box-shadow: 3px 3px 0 var(--sticker-shadow);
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
  .agent-log > * {
    scroll-margin-bottom: 170px;
  }
  .agent-input {
    bottom: calc(86px + env(safe-area-inset-bottom));
  }
}
</style>
