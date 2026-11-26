<script setup lang="ts">
import { computed, nextTick, ref, watch, type Component } from "vue";
import {
  Baby,
  ChartColumn,
  Mic,
  Milk,
  Moon,
  NotebookPen,
  Pill,
  Ruler,
  SendHorizontal,
  Syringe,
  Thermometer,
} from "@lucide/vue";
import type { GrowthEntry } from "../types";
import type { VoiceDraft } from "../domain/care-types";
import { classifyHomeInput, type AgentCard } from "../domain/agent";
import { canDirectSaveVoice } from "../domain/voice-direct";
import { describeCare } from "../domain/care-records";
import { formatTime, localDate } from "../domain/date";
import { createId } from "../domain/id";
import { aiErrorMessage } from "../lib/ai-service";
import type { EditProposal } from "../domain/agent-edit";
import { askRecords, type AskTurn } from "../lib/ask-records";

const props = defineProps<{
  entries: GrowthEntry[];
  ageMonths?: number;
  babyName?: string;
  /** 刚直存的那一批，12 秒内可撤销或修改。 */
  recent?: { id: string } | null;
  /** 直存一批本机规则解析出的草稿；返回是否成功。 */
  save: (drafts: VoiceDraft[], batchId: string) => Promise<boolean>;
  /** 家长确认后保存一条修改草稿；返回是否成功。 */
  applyEdit: (proposal: EditProposal) => Promise<boolean>;
}>();
const emit = defineEmits<{
  voice: [text?: string];
  classic: [];
  open: [entry: GrowthEntry];
  undo: [id: string];
  edit: [id: string];
}>();

const ICONS: Record<AgentCard["kind"], Component> = {
  feeding: Milk,
  sleep: Moon,
  diaper: Baby,
  measurement: Ruler,
  temperature: Thermometer,
  medicine: Pill,
  vaccination: Syringe,
  note: NotebookPen,
  stat: ChartColumn,
};
const MAX_TODAY_CARDS = 8;

interface Card extends AgentCard {
  entry?: GrowthEntry;
}
interface Message {
  id: string;
  from: "parent" | "agent";
  text: string;
  cards?: Card[];
  note?: string;
  /** 说不清是记录还是提问时，让家长二选一。 */
  choiceFor?: string;
  failed?: boolean;
  toClassic?: boolean;
  /** 等家长确认的修改草稿。 */
  proposal?: EditProposal;
  edited?: boolean;
}

const input = ref("");
const busy = ref(false);
const messages = ref<Message[]>([]);
const lastSaved = ref<string>();
const turns: AskTurn[] = [];
const log = ref<HTMLElement>();

const today = localDate();
const datedTime = (at: string) => `${at.startsWith(today) ? "" : `${at.slice(5, 10)} `}${formatTime(at)}`;
const careCard = (care: NonNullable<GrowthEntry["care"]>, at: string): Card => ({
  kind: care.kind,
  title: `${datedTime(at)} ${describeCare(care).replace(/^已记录/, "")}`.trim(),
});
const entryCard = (entry: GrowthEntry, summary?: string): Card => ({
  ...careCard(entry.care!, entry.capturedAt),
  ...(summary ? { title: `${datedTime(entry.capturedAt)} ${summary}` } : {}),
  entry,
});

/** 打开时今天已有的记录固定排在最前；之后新记的出现在对话里，不重复。 */
const openedWith = new Set(
  props.entries.filter((entry) => entry.care && entry.capturedAt.startsWith(today)).map((entry) => entry.id),
);
const todayCards = computed(() =>
  props.entries
    .filter((entry) => openedWith.has(entry.id) && entry.care)
    .sort((a, b) => a.capturedAt.localeCompare(b.capturedAt))
    .map((entry) => entryCard(entry)),
);
const feed = computed<Message[]>(() => {
  const cards = todayCards.value;
  if (!cards.length) return messages.value;
  const hidden = cards.length - MAX_TODAY_CARDS;
  return [
    {
      id: "today",
      from: "agent",
      text: `今天已记 ${cards.length} 条`,
      cards: cards.slice(-MAX_TODAY_CARDS),
      note: hidden > 0 ? `更早的 ${hidden} 条在经典模式的时间轴里。点一条可以查看和修改。` : "点一条可以查看和修改。",
    },
    ...messages.value,
  ];
});

const scrollToEnd = () =>
  nextTick(() => log.value?.lastElementChild?.scrollIntoView({ block: "end", behavior: "smooth" }));
// 「正在看记录…」消失后页面会变矮，回答落定时再滚一次，确认按钮才不会被输入栏挡住。
watch(busy, scrollToEnd, { flush: "post" });

function push(message: Omit<Message, "id">) {
  const id = createId();
  messages.value.push({ ...message, id });
  void scrollToEnd();
  return id;
}

async function ask(text: string, edit = false) {
  busy.value = true;
  try {
    const result = await askRecords(text, {
      entries: props.entries,
      ageMonths: props.ageMonths,
      babyName: props.babyName,
      history: turns,
      edit,
    });
    if (result.usedAi || result.local) turns.push({ question: text, answer: result.text });
    push({
      from: "agent",
      text: result.text,
      cards: result.cards.map((card) => ("entry" in card ? entryCard(card.entry, card.summary) : card)),
      proposal: result.proposal,
      note: result.local
        ? "本机直接算的，没有调用模型。"
        : !result.usedAi
        ? "固定回复，没有调用模型。"
        : [
            ...result.looked,
            result.degraded ? "当前模型不支持查逐条记录，只发了按天汇总" : "",
          ].filter(Boolean).join("；"),
    });
  } catch (cause) {
    push({ from: "agent", text: aiErrorMessage(cause), failed: true, toClassic: true });
  } finally {
    busy.value = false;
  }
}

async function record(text: string, drafts: VoiceDraft[]) {
  if (!canDirectSaveVoice(drafts, "local")) {
    push({ from: "agent", text: "这条需要你核对一下再保存，已经打开确认窗口。" });
    emit("voice", text);
    return;
  }
  busy.value = true;
  try {
    if (await props.save(drafts, createId()))
      lastSaved.value = push({
        from: "agent",
        text: "已记下",
        cards: drafts.map((draft) => careCard(draft, draft.capturedAt)),
      });
    else push({ from: "agent", text: "这次没能保存，请再试一次。", failed: true });
  } finally {
    busy.value = false;
  }
}

function undo(message: Message) {
  emit("undo", props.recent!.id);
  lastSaved.value = undefined;
  message.text = message.edited ? "已撤销这次修改。" : "已撤销，没有保存。";
  message.cards = undefined;
}

async function confirmEdit(message: Message) {
  const proposal = message.proposal!;
  busy.value = true;
  try {
    if (!(await props.applyEdit(proposal))) {
      push({ from: "agent", text: "这次没能保存修改，请再试一次。", failed: true });
      return;
    }
    message.proposal = undefined;
    message.edited = true;
    message.text = "已修改";
    message.note = undefined;
    message.cards = [careCard(proposal.draft.care!, proposal.draft.capturedAt)];
    lastSaved.value = message.id;
  } finally {
    busy.value = false;
  }
}

function cancelEdit(message: Message) {
  message.proposal = undefined;
  message.text = "已取消，没有修改。";
  message.note = undefined;
}

async function submit() {
  const text = input.value.trim();
  if (!text || busy.value) return;
  input.value = "";
  // 一次只留一个修改草稿：说了新的话，之前没确认的就作废。
  messages.value.filter((message) => message.proposal).forEach(cancelEdit);
  push({ from: "parent", text });
  const intent = classifyHomeInput(text);
  if (intent.kind === "ask") await ask(text);
  else if (intent.kind === "record") await record(text, intent.drafts);
  else if (intent.kind === "edit") await ask(text, true);
  else if (intent.kind === "remove")
    push({
      from: "agent",
      text: "不能用对话删除记录。今天的记录点上面的卡片，在详情里删除；更早的在经典模式的时间轴里。",
      toClassic: true,
    });
  else push({ from: "agent", text: "这句是要记下来，还是想问记录？", choiceFor: text });
}

function choose(message: Message, action: "record" | "ask") {
  const text = message.choiceFor!;
  message.choiceFor = undefined;
  if (action === "record") emit("voice", text);
  else void ask(text);
}
</script>

<template>
  <section class="agent-home" aria-label="助手">
    <div ref="log" class="agent-log" role="log" aria-live="polite">
      <p v-if="!messages.length" class="agent-empty">
        说一句就记下，问一句就查记录。提问会把相关记录的时间和数量发给你配置的模型，不发备注、原话、姓名和照片；不给医疗建议。
      </p>
      <div
        v-for="message in feed"
        :key="message.id"
        :class="['agent-bubble', message.from, { failed: message.failed }]"
      >
        <p>{{ message.text }}</p>
        <ul v-if="message.cards?.length" class="agent-cards">
          <li v-for="(card, index) in message.cards" :key="index">
            <component
              :is="card.entry ? 'button' : 'div'"
              class="agent-card"
              :type="card.entry ? 'button' : undefined"
              :data-care="card.kind"
              @click="card.entry && emit('open', card.entry)"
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
        <div v-if="recent && message.id === lastSaved" class="agent-actions">
          <button class="button button-secondary small" type="button" @click="undo(message)">撤销</button>
          <button class="button button-secondary small" type="button" @click="emit('edit', recent.id)">修改</button>
        </div>
        <div v-if="message.toClassic" class="agent-actions">
          <button class="button button-secondary small" type="button" @click="emit('classic')">切回经典模式</button>
        </div>
      </div>
      <p v-if="busy" class="agent-bubble agent pending">正在看记录…</p>
    </div>
    <form class="agent-input" @submit.prevent="submit()">
      <input
        v-model="input"
        maxlength="200"
        enterkeyhint="send"
        placeholder="说一句或问一句…"
        aria-label="记录或提问"
      />
      <button class="agent-icon" type="button" aria-label="语音记录" @click="emit('voice')">
        <Mic :size="20" aria-hidden="true" />
      </button>
      <button class="agent-icon send" type="submit" aria-label="发送" :disabled="!input.trim() || busy">
        <SendHorizontal :size="20" aria-hidden="true" />
      </button>
    </form>
  </section>
</template>

<style scoped>
.agent-home {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  min-width: 0;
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
