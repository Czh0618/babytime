<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Pause, Play, Square } from "@lucide/vue";
import {
  elapsedSeconds,
  feedingSideMinutes,
  formatClock,
  isTimerPaused,
  type ActiveTimer,
  type TimerSide,
} from "../domain/timer";
import { type quickContext, type QuickKind } from "../domain/quick";
import { formatTime } from "../domain/date";

const props = withDefaults(
  defineProps<{
    timer: ActiveTimer | null;
    context: ReturnType<typeof quickContext>;
    recent?: { id: string; label: string; at: string; editLabel?: string } | null;
    night?: boolean;
  }>(),
  { night: false, recent: null },
);
const emit = defineEmits<{
  quick: [kind: QuickKind];
  repeat: [];
  undo: [id: string];
  edit: [id: string];
  manualSleep: [asleep: string, awake: string];
  start: [side: TimerSide];
  switch: [side: TimerSide];
  pause: [];
  resume: [];
  finish: [];
  cancel: [];
}>();

const manualSleepOpen = ref(false);
const asleepTime = ref("");
const awakeTime = ref("");

function submitManualSleep() {
  if (!asleepTime.value || !awakeTime.value || asleepTime.value === awakeTime.value)
    return;
  emit("manualSleep", asleepTime.value, awakeTime.value);
  manualSleepOpen.value = false;
  asleepTime.value = "";
  awakeTime.value = "";
}

const now = ref(Date.now());
let ticker: ReturnType<typeof setInterval> | undefined;
const started = computed(() => props.timer !== null);
const paused = computed(() => Boolean(props.timer && isTimerPaused(props.timer)));

function tick() {
  now.value = Date.now();
}
function syncTicker() {
  clearInterval(ticker);
  if (started.value && !paused.value) {
    tick();
    ticker = setInterval(tick, 1000);
  }
}
onMounted(syncTicker);
onBeforeUnmount(() => clearInterval(ticker));
watch([started, paused], syncTicker);

const elapsed = computed(() =>
  props.timer ? elapsedSeconds(props.timer, new Date(now.value)) : 0,
);
const clock = computed(() => formatClock(elapsed.value));
const sides = computed(() =>
  props.timer ? feedingSideMinutes(props.timer, new Date(now.value)) : null,
);
const runningLabel = computed(() => {
  const timer = props.timer;
  if (!timer) return "";
  const side = timer.side === "right" ? "右" : "左";
  const prefix = paused.value ? "亲喂已暂停" : "亲喂中";
  const parts = sides.value
    ? [
        sides.value.left ? `左 ${sides.value.left} 分` : "",
        sides.value.right ? `右 ${sides.value.right} 分` : "",
      ].filter(Boolean)
    : [];
  return `${prefix} · ${side}侧 · ${formatTime(timer.startedAt)} 开始${parts.length ? `（${parts.join(" · ")}）` : ""}`;
});
const otherSide = computed<TimerSide>(() =>
  props.timer?.side === "left" ? "right" : "left",
);
</script>

<template>
  <section class="quick-log" :class="{ 'night-mode': props.night }">
    <div class="quick-head">
      <h2>记一次</h2>
      <button
        class="link-button"
        type="button"
        @click="manualSleepOpen = !manualSleepOpen"
      >
        {{ manualSleepOpen ? "收起补记" : "补记一觉" }}
      </button>
    </div>
    <div class="quick-actions">
      <button
        v-for="action in context.actions"
        :key="action.id"
        class="quick-button"
        :data-quick="action.id"
        type="button"
        @click="emit('quick', action.id)"
      >
        <span class="quick-label"><span aria-hidden="true">{{ { feeding: '🍼', diaper: '🧷', asleep: '😴', awake: '🌞' }[action.id] }}</span> {{ action.label }}</span>
        <small v-if="action.id === 'feeding' && context.feedingHint">{{ context.feedingHint }}</small>
      </button>
      <button v-if="context.repeat" class="quick-button repeat-feeding" data-quick="feeding" type="button" @click="emit('repeat')"><span><span aria-hidden="true">🍼</span> 同上次 · {{ context.repeat.amountMl }}ml</span></button>
    </div>
    <form
      v-if="manualSleepOpen"
      class="manual-sleep-form"
      @submit.prevent="submitManualSleep"
    >
      <div class="manual-sleep-fields">
        <label class="field"
          ><span>几点睡着</span
          ><input v-model="asleepTime" type="time" required
        /></label>
        <label class="field"
          ><span>几点醒来</span
          ><input v-model="awakeTime" type="time" required
        /></label>
      </div>
      <div class="manual-sleep-actions">
        <button
          class="button button-primary small"
          type="submit"
          :disabled="!asleepTime || !awakeTime || asleepTime === awakeTime"
        >
          保存这觉
        </button>
        <button
          class="button button-ghost small"
          type="button"
          @click="manualSleepOpen = false"
        >
          取消
        </button>
      </div>
    </form>
    <p v-if="recent" class="quick-undo" role="status">
      已记下 {{ recent.label }} · {{ formatTime(recent.at) }}
      <button class="link-button" type="button" @click="emit('edit', recent.id)">
        {{ recent.editLabel || "补充详情" }}
      </button>
      <button class="link-button" type="button" @click="emit('undo', recent.id)">
        撤销
      </button>
    </p>

    <div class="timer-block" :data-timer-state="!timer ? 'idle' : paused ? 'paused' : 'running'">
      <div class="quick-head">
        <h2>计时</h2>
        <span v-if="!timer">亲喂分侧计时，睡觉用「记一次 / 补记一觉」</span>
      </div>
      <div v-if="!timer" class="timer-starts">
        <button
          class="button button-secondary"
          type="button"
          @click="emit('start', 'left')"
        >
          <Play :size="15" aria-hidden="true" />亲喂 · 左
        </button>
        <button
          class="button button-secondary"
          type="button"
          @click="emit('start', 'right')"
        >
          <Play :size="15" aria-hidden="true" />亲喂 · 右
        </button>
      </div>
      <div v-else class="timer-running" role="status" aria-live="polite">
        <p class="timer-clock">{{ clock }}</p>
        <p class="timer-meta">{{ runningLabel }}</p>
        <div class="timer-actions">
          <button
            class="button button-secondary"
            type="button"
            @click="paused ? emit('resume') : emit('pause')"
          >
            <Play v-if="paused" :size="14" aria-hidden="true" />
            <Pause v-else :size="14" aria-hidden="true" />
            {{ paused ? "继续" : "暂停" }}
          </button>
          <button
            class="button button-secondary"
            type="button"
            @click="emit('switch', otherSide)"
          >
            换到{{ otherSide === 'right' ? '右' : '左' }}边
          </button>
          <button
            class="button button-primary"
            type="button"
            @click="emit('finish')"
          >
            <Square :size="14" aria-hidden="true" />结束并记录
          </button>
          <button
            class="button button-ghost"
            type="button"
            @click="emit('cancel')"
          >
            放弃
          </button>
        </div>
        <p class="timer-hint">结束时先给你一条草稿，确认后才会存档。</p>
      </div>
    </div>
  </section>
</template>

<style scoped>
.quick-log {
  display: grid;
  gap: 12px;
  padding: 16px 15px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--surface);
  min-width: 0;
}
.quick-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}
.quick-head h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 500;
}
.quick-head span {
  color: var(--muted);
  font-size: var(--font-xs);
}
.quick-actions {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
.quick-button {
  min-height: 56px;
  padding: 8px 4px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--tint);
  color: var(--ink);
  font-size: 15px;
  font-weight: 500;
  cursor: pointer;
}
.quick-button:active {
  background: var(--line);
}
.quick-undo {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0;
  color: var(--muted);
  font-size: var(--font-xs);
}
.manual-sleep-form {
  display: grid;
  gap: 10px;
  padding: 12px;
  border-radius: 12px;
  background: var(--tint);
}
.manual-sleep-fields {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.manual-sleep-actions {
  display: flex;
  gap: 8px;
}
.link-button {
  padding: 4px 2px;
  border: 0;
  background: transparent;
  color: var(--accent);
  font-size: var(--font-xs);
  text-decoration: underline;
  cursor: pointer;
}
.timer-block {
  display: grid;
  gap: 10px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
}
.timer-starts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.timer-starts .button {
  flex: 1 1 auto;
  min-width: 96px;
}
.timer-running {
  display: grid;
  gap: 8px;
}
.timer-clock {
  margin: 0;
  font-size: clamp(30px, 9vw, 40px);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  letter-spacing: 1px;
  color: var(--ink);
}
.timer-meta {
  margin: 0;
  color: var(--muted);
  font-size: var(--font-xs);
  line-height: 1.6;
}
.timer-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 2px;
}
.timer-actions .button {
  flex: 1 1 auto;
  min-width: 104px;
}
.timer-hint {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
}
.night-mode .quick-button {
  min-height: 68px;
  font-size: 17px;
}
.night-mode .timer-starts .button,
.night-mode .timer-actions .button {
  min-height: 54px;
  font-size: 15px;
}
@media (max-width: 400px) {
  .quick-log {
    padding: 14px 12px;
  }
  .quick-actions {
    gap: 6px;
  }
  .quick-button {
    min-height: 52px;
    font-size: 14px;
  }
  .timer-starts .button {
    min-width: 88px;
    font-size: 13px;
  }
}
</style>

<style scoped>
.quick-actions { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.quick-button { display: flex; flex-direction: column; justify-content: center; gap: 5px; min-height: 58px; }
.quick-button small { font-size: var(--font-xs); font-weight: normal; }
</style>

<style scoped>
.quick-log { border-radius: var(--radius); border: 2px solid var(--sticker-border); box-shadow: 4px 4px 0 var(--sticker-shadow); }
.quick-button { border: 2px solid var(--sticker-border); border-radius: 20px; box-shadow: 3px 3px 0 var(--sticker-shadow); min-height: 76px; font-size: 17px; font-weight: 750; }
.quick-button[data-quick="feeding"] { background: var(--care-feeding-bg); color: var(--care-feeding-ink); }
.quick-button[data-quick="diaper"] { background: var(--care-diaper-bg); color: var(--care-diaper-ink); }
.quick-button[data-quick="asleep"], .quick-button[data-quick="awake"] { background: var(--care-sleep-bg); color: var(--care-sleep-ink); }
.night-mode.quick-log, .night-mode .quick-button { box-shadow: none; border: 1px solid var(--line); }
.night-mode .quick-button { background: var(--tint); color: var(--ink); }
.night-mode .quick-label > span, .night-mode .repeat-feeding [aria-hidden] { display: none; }
@media (prefers-reduced-motion: no-preference) {
 .quick-button { transition: transform .12s ease-out, box-shadow .12s ease-out; }
 .quick-button:active { transform: translate(3px, 3px); box-shadow: none; }
 .night-mode .quick-button:active { transform: none; }
}
</style>
