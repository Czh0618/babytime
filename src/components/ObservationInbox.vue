<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { AudioLines, Link2, RefreshCw } from "@lucide/vue";
import { describeCare } from "../domain/care-records";
import type { CareObservation, FeedingMethod } from "../domain/care-types";
import { createId } from "../domain/id";
import {
  batchReviewRequest, eventLocalTime, formatObservationNote, isObservationSettling,
  nearbyEntriesInRange, observationTime, reviewRequest, suggestObservationReason,
  summarizeObservation, summarizeObservationBatch, type ObservationSummary,
} from "../domain/observation-review";
import type { ObservationCandidate, ObservationDecision, ObservationDevice } from "../domain/observations";
import { ongoingSleep } from "../domain/sleep";
import { SyncApiError, syncApiRequest, syncState } from "../lib/sync-service";
import { useObservationLive } from "../lib/observation-live";
import type { BabyProfile, GrowthEntry } from "../types";

type ReasonMode = "sleep" | "feeding" | "diaper" | "note";
type DiaperKind = "dirty" | "wet" | "mixed";

const props = defineProps<{
  babyId: string;
  profiles: BabyProfile[];
  entries: GrowthEntry[];
  sync: () => Promise<void>;
}>();

const NOTE_PRESETS = ["闹觉", "求抱抱", "肠胀气", "吐奶", "哭闹安抚"] as const;
const devices = ref<ObservationDevice[]>([]);
const items = ref<ObservationCandidate[]>([]);
const selectedId = ref("");
const checkedIds = ref<string[]>([]);
const batchMode = ref(false);
const target = ref("");
const time = ref("");
const mode = ref<ReasonMode>("note");
const feedingMethod = ref<FeedingMethod>("bottle-formula");
const amountMl = ref("");
const feedingMinutes = ref("");
const diaperKind = ref<DiaperKind>("dirty");
const noteText = ref("闹觉");
const loading = ref(false);
const saving = ref(false);
const error = ref("");
const info = ref("");
const nowTick = ref(Date.now());
const busy = computed(() => loading.value || saving.value);
const pending = computed(() => items.value.filter(item => item.status === "pending" && item.evidence.length));
const collecting = computed(() => pending.value.filter(item => isObservationSettling(item, nowTick.value)));
const readyPending = computed(() => pending.value.filter(item => !isObservationSettling(item, nowTick.value)));
const history = computed(() => items.value.filter(item =>
  ["accepted", "merged", "ignored"].includes(item.status) && item.evidence.length));
const current = computed(() => pending.value.find(item => item.id === selectedId.value) ?? readyPending.value[0]);
const evidence = computed(() => current.value?.evidence[0]);
const checkedItems = computed(() => pending.value.filter(item => checkedIds.value.includes(item.id)));
const isBatchEditing = computed(() => batchMode.value && checkedItems.value.length >= 2);
const batchSummary = computed(() => checkedItems.value.length >= 2 ? summarizeObservationBatch(checkedItems.value) : null);
const summaryCache = computed(() => {
  const map = new Map<string, ObservationSummary>();
  for (const item of items.value) {
    const summary = summarizeObservation(item);
    if (summary) map.set(item.id, summary);
  }
  return map;
});
const summaryOf = (item: ObservationCandidate) => summaryCache.value.get(item.id);
const deviceLabel = (deviceId: string) =>
  devices.value.find(device => device.id === deviceId)?.name || "设备";
const deviceName = (item: ObservationCandidate) => {
  const ids = summaryOf(item)?.deviceIds ?? (item.evidence[0] ? [item.evidence[0].deviceId] : []);
  return [...new Set(ids.map(deviceLabel))].join("、") || "设备";
};
const relevantDevices = computed(() => devices.value.filter(device =>
  device.status === "active" && (!device.babyId || device.babyId === props.babyId)));
const gaps = computed(() => relevantDevices.value.flatMap(device => device.gaps.map(gap => ({ ...gap, name: device.name })))
  .sort((left, right) => Date.parse(right.to) - Date.parse(left.to)).slice(0, 3));
const statusText = { accepted: "已确认记录", merged: "已关联手记", ignored: "已忽略", pending: "待核对", undone: "已撤销", expired: "已过期" };
const stamp = (item: ObservationCandidate) => summaryOf(item)?.label ?? observationTime(item.evidence[0]!).replace("T", " ");
const sound = (item: ObservationCandidate) => (summaryOf(item)?.sound ?? item.evidence[0]?.data?.sound) === "cry" ? "疑似哭声" : "环境声响";
const detailLine = (item: ObservationCandidate) => summaryOf(item)?.detailText ?? `${item.evidence.length} 次信号`;
const babyName = computed(() => props.profiles.find(baby => baby.id === target.value)?.name || "所选宝宝");
const currentSummary = computed(() => current.value ? summaryOf(current.value) : undefined);
const currentSuggestion = computed(() => current.value ? suggestObservationReason(props.entries, target.value, current.value) : undefined);

function hasOngoingSleepAt(babyId: string, localTime: string) {
  if (!babyId || !localTime) return false;
  const scoped = props.entries
    .filter(entry => !entry.demo && entry.babyId === babyId)
    .map(entry => ({ ...entry, capturedAt: `${entry.capturedAt}:00Z` }));
  return Boolean(ongoingSleep(scoped, new Date(`${localTime}:00Z`)));
}

function quickMatch(item: ObservationCandidate): GrowthEntry | undefined {
  const baby = item.babyId ?? props.babyId;
  const summary = summaryOf(item);
  if (!baby || !summary) return undefined;
  return nearbyEntriesInRange(props.entries, baby, summary.startAt, summary.endAt, 20)
    .find(entry => Boolean(entry.updatedAt));
}

const matchedPairs = computed(() => pending.value
  .map(item => ({ item, entry: quickMatch(item) }))
  .filter((pair): pair is { item: ObservationCandidate; entry: GrowthEntry } => Boolean(pair.entry)));

const nearby = computed(() => {
  const summary = isBatchEditing.value ? batchSummary.value : currentSummary.value;
  if (!summary) return [];
  const start = time.value || summary.startAt;
  const end = time.value && time.value !== summary.startAt ? time.value : summary.endAt;
  return nearbyEntriesInRange(props.entries, target.value, start, end, 30);
});
const canWake = computed(() => hasOngoingSleepAt(target.value, time.value));
const primaryLabel = computed(() => {
  if (isBatchEditing.value) {
    const count = checkedItems.value.length;
    if (mode.value === "sleep") return `合并 ${count} 段并确认醒来`;
    if (mode.value === "feeding") return `合并 ${count} 段并记喂奶`;
    if (mode.value === "diaper") return `合并 ${count} 段并记换尿布`;
    return `合并 ${count} 段并记哭闹备注`;
  }
  const prefix = current.value?.babyId && current.value.babyId !== target.value ? `改为${babyName.value}并` : "";
  if (mode.value === "sleep") return `${prefix}确认醒来`;
  if (mode.value === "feeding") return `${prefix}记喂奶`;
  if (mode.value === "diaper") return `${prefix}记换尿布`;
  return `${prefix}记哭闹备注`;
});
const canSubmit = computed(() => {
  if (busy.value || !time.value || !target.value) return false;
  if (mode.value === "sleep") return canWake.value;
  if (mode.value === "note") return Boolean(noteText.value.trim());
  if (mode.value === "feeding") {
    const ml = amountMl.value === "" ? undefined : Number(amountMl.value);
    const min = feedingMinutes.value === "" ? undefined : Number(feedingMinutes.value);
    if (ml !== undefined && (!Number.isFinite(ml) || ml < 1 || ml > 1000)) return false;
    if (min !== undefined && (!Number.isFinite(min) || min < 1 || min > 240)) return false;
  }
  return true;
});

let disposed = false;
let refreshPending = false;
const retries = new Map<string, { key: string; operationId: string }>();
let tickTimer: ReturnType<typeof setInterval> | undefined;
const live = useObservationLive();
const revisions = computed(() => live.snapshot.value === null ? null : JSON.stringify(
  live.snapshot.value.devices.map(device => [device.id, device.revision] as const).sort(([left], [right]) => left.localeCompare(right)),
));
watch(() => live.snapshot.value?.serverTime, value => {
  const parsed = value ? Date.parse(value) : NaN;
  if (Number.isFinite(parsed)) nowTick.value = parsed;
});

function syncFormToCurrent() {
  const item = current.value;
  if (!item || !item.evidence.length) return;
  const summary = summaryOf(item);
  const nextBaby = item.babyId ?? props.babyId;
  const nextTime = summary?.startAt ?? observationTime(item.evidence[0]!);
  const suggestion = suggestObservationReason(props.entries, nextBaby, item);
  target.value = nextBaby;
  time.value = nextTime;
  mode.value = suggestion.mode;
  amountMl.value = "";
  feedingMinutes.value = "";
  diaperKind.value = "dirty";
  noteText.value = suggestion.noteText ?? "闹觉";
}

function toggleChecked(id: string) {
  if (checkedIds.value.includes(id)) {
    checkedIds.value = checkedIds.value.filter(other => other !== id);
    if (checkedIds.value.length < 2 && batchMode.value) closeBatchEdit();
  } else {
    checkedIds.value = [...checkedIds.value, id];
  }
}

function closeBatchEdit() {
  if (!batchMode.value) return;
  batchMode.value = false;
  syncFormToCurrent();
}

function clearChecked() {
  checkedIds.value = [];
  closeBatchEdit();
}

function startBatchEdit() {
  if (checkedItems.value.length < 2 || !batchSummary.value) return;
  const combined = batchSummary.value;
  const nextBaby = checkedItems.value.find(item => item.babyId)?.babyId ?? props.babyId;
  target.value = nextBaby;
  time.value = combined.startAt;
  const suggestion = suggestObservationReason(props.entries, nextBaby, {
    ...checkedItems.value[0]!,
    evidence: checkedItems.value.flatMap(item => item.evidence),
  });
  mode.value = suggestion.mode;
  amountMl.value = "";
  feedingMinutes.value = "";
  diaperKind.value = "dirty";
  noteText.value = formatObservationNote(suggestion.notePreset ?? "闹觉", combined);
  batchMode.value = true;
}

function notePresetValue(preset: string) {
  return formatObservationNote(preset, isBatchEditing.value ? batchSummary.value : currentSummary.value);
}

function selectNotePreset(preset: string) {
  noteText.value = notePresetValue(preset);
}

watch(() => current.value?.id, (id, old) => {
  if (id === old) return;
  syncFormToCurrent();
});

function buildCare(): CareObservation {
  if (mode.value === "sleep") {
    return { kind: "sleep", sleepState: "awake", sourceText: "家长核对设备观察后确认醒来" };
  }
  if (mode.value === "feeding") {
    const ml = amountMl.value === "" ? undefined : Number(amountMl.value);
    const min = feedingMinutes.value === "" ? undefined : Number(feedingMinutes.value);
    return {
      kind: "feeding",
      feedingMethod: feedingMethod.value,
      ...(ml !== undefined ? { amountMl: ml } : {}),
      ...(min !== undefined ? { durationMinutes: min } : {}),
      sourceText: "家长核对设备观察后记录喂奶",
    };
  }
  if (mode.value === "diaper") {
    return { kind: "diaper", diaper: diaperKind.value, sourceText: "家长核对设备观察后记录换尿布" };
  }
  return { kind: "note", sourceText: noteText.value.trim() };
}

async function refresh() {
  if (disposed || document.hidden || !navigator.onLine) return;
  if (busy.value) {
    refreshPending = true;
    return;
  }
  refreshPending = false;
  loading.value = true;
  error.value = "";
  try {
    const result = await syncApiRequest<{ devices: ObservationDevice[] }>("GET", "/sync/observations/devices");
    if (disposed) return;
    devices.value = result.devices;
    if (!devices.value.length) {
      items.value = [];
      return;
    }
    const path = `/sync/observations/candidates?babyId=${encodeURIComponent(props.babyId)}`;
    const response = await syncApiRequest<{ candidates: ObservationCandidate[] }>("GET", path);
    if (!disposed) {
      items.value = response.candidates;
      const pendingSet = new Set(response.candidates.filter(item => item.status === "pending" && item.evidence.length).map(item => item.id));
      checkedIds.value = checkedIds.value.filter(id => pendingSet.has(id));
      if (checkedIds.value.length < 2) batchMode.value = false;
      if (current.value && !time.value) syncFormToCurrent();
    }
  } catch (cause) {
    if (devices.value.length || !(cause instanceof SyncApiError)) {
      error.value = cause instanceof Error ? cause.message : "设备观察刷新失败。";
    }
  } finally {
    loading.value = false;
    if (refreshPending) void refresh();
  }
}

async function resolveOne(
  item: ObservationCandidate,
  decision: ObservationDecision,
  babyId: string,
  capturedAt: string,
  entry?: GrowthEntry,
  care?: CareObservation,
) {
  const request = reviewRequest(item, decision, babyId, capturedAt, "", entry, care);
  const key = JSON.stringify([item.id, request]);
  let retry = retries.get(item.id);
  if (retry?.key !== key) {
    retry = { key, operationId: createId() };
    retries.set(item.id, retry);
  }
  request.operationId = retry.operationId;
  const result = await syncApiRequest<{ candidate: ObservationCandidate; syncNow: number | null }>(
    "POST", `/sync/observations/candidates/${encodeURIComponent(item.id)}/resolve`, request,
  );
  retries.delete(item.id);
  return result;
}

async function decide(item: ObservationCandidate, decision: ObservationDecision, entry?: GrowthEntry) {
  if (busy.value || disposed) return;
  error.value = "";
  info.value = "";
  saving.value = true;
  let reload = false;
  try {
    const isCurrent = item.id === current.value?.id;
    const baby = entry?.babyId ?? (isCurrent ? target.value : (item.babyId ?? props.babyId));
    const at = isCurrent ? time.value : (item.evidence[0] ? observationTime(item.evidence[0]) : "");
    const care = decision === "accept" || decision === "adjust" ? buildCare() : undefined;
    const result = await resolveOne(item, decision, baby, at, entry, care);
    if (disposed) return;
    items.value = items.value.map(other => other.id === item.id ? result.candidate : other);
    info.value = statusText[result.candidate.status];
    if (result.syncNow !== null) {
      await props.sync();
      if (syncState.value.error || !navigator.onLine) info.value += "，本机记录待同步";
    }
    reload = true;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "处理失败，请刷新后再试。";
    if (cause instanceof SyncApiError && cause.outcome === "unknown") error.value += " 结果待核实，重试将沿用同一次操作。";
  } finally {
    saving.value = false;
    if (reload || refreshPending) await refresh();
  }
}

async function batchLinkMatched() {
  if (busy.value || disposed || !matchedPairs.value.length) return;
  error.value = "";
  info.value = "";
  saving.value = true;
  let linked = 0;
  try {
    for (const { item, entry } of matchedPairs.value) {
      const result = await resolveOne(item, "merge", entry.babyId ?? props.babyId, observationTime(item.evidence[0]!), entry);
      if (disposed) return;
      items.value = items.value.map(other => other.id === item.id ? result.candidate : other);
      linked++;
    }
    info.value = `已一键关联 ${linked} 段观察到对应手记。`;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "批量关联中断，请刷新后检查。";
  } finally {
    saving.value = false;
    await refresh();
  }
}

async function resolveBatch(
  batchItems: ObservationCandidate[],
  decision: Exclude<ObservationDecision, "undo">,
  babyId: string,
  capturedAt: string,
  entry?: GrowthEntry,
  care?: CareObservation,
) {
  const request = batchReviewRequest(batchItems, decision, babyId, capturedAt, "", entry, care);
  const batchKey = `batch:${batchItems.map(item => `${item.id}@${item.version}`).sort().join(",")}`;
  const key = JSON.stringify([batchKey, request]);
  let retry = retries.get(batchKey);
  if (retry?.key !== key) {
    retry = { key, operationId: createId() };
    retries.set(batchKey, retry);
  }
  request.operationId = retry.operationId;
  const result = await syncApiRequest<{ candidates: ObservationCandidate[]; recordId: string | null; syncNow: number | null }>(
    "POST", "/sync/observations/candidates/resolve-batch", request,
  );
  retries.delete(batchKey);
  return result;
}

async function decideBatch(decision: Exclude<ObservationDecision, "undo">, entry?: GrowthEntry) {
  if (busy.value || disposed || checkedItems.value.length < 2) return;
  error.value = "";
  info.value = "";
  saving.value = true;
  let reload = false;
  try {
    const batch = [...checkedItems.value];
    const baby = entry?.babyId ?? target.value ?? batch.find(item => item.babyId)?.babyId ?? props.babyId;
    const at = time.value || batchSummary.value?.startAt || "";
    const care = decision === "accept" || decision === "adjust" ? buildCare() : undefined;
    const result = await resolveBatch(batch, decision, baby, at, entry, care);
    if (disposed) return;
    const updated = new Map(result.candidates.map(item => [item.id, item]));
    items.value = items.value.map(other => updated.get(other.id) ?? other);
    clearChecked();
    info.value = decision === "ignore"
      ? `已批量忽略 ${result.candidates.length} 段待核对观察。`
      : decision === "merge"
        ? `已将 ${result.candidates.length} 段观察合并关联到同一条手记。`
        : `已将 ${result.candidates.length} 段观察合并为 1 条记录。`;
    if (result.syncNow !== null) {
      await props.sync();
      if (syncState.value.error || !navigator.onLine) info.value += "，本机记录待同步";
    }
    reload = true;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "合并处理失败，请刷新后再试。";
    if (cause instanceof SyncApiError && cause.outcome === "unknown") error.value += " 结果待核实，重试将沿用同一次操作。";
  } finally {
    saving.value = false;
    if (reload || refreshPending) await refresh();
  }
}

async function batchIgnoreAll() {
  if (busy.value || disposed || pending.value.length < 2) return;
  if (!window.confirm(`确定忽略全部 ${pending.value.length} 段待核对观察？后续仍可在「已处理的观察」里逐条撤销。`)) return;
  error.value = "";
  info.value = "";
  saving.value = true;
  try {
    const batch = [...pending.value];
    const result = await resolveBatch(batch, "ignore", "", "");
    if (disposed) return;
    const updated = new Map(result.candidates.map(item => [item.id, item]));
    items.value = items.value.map(other => updated.get(other.id) ?? other);
    clearChecked();
    info.value = `已批量忽略 ${result.candidates.length} 段待核对观察。`;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "批量忽略中断，请刷新后检查。";
    if (cause instanceof SyncApiError && cause.outcome === "unknown") error.value += " 结果待核实，重试将沿用同一次操作。";
  } finally {
    saving.value = false;
    await refresh();
  }
}

watch(revisions, value => { if (value !== null) void refresh(); });
watch(live.connected, value => { if (value && refreshPending) void refresh(); });
onMounted(() => {
  void refresh();
  tickTimer = setInterval(() => {
    if (!document.hidden) nowTick.value = Date.now();
  }, 30_000);
});
onBeforeUnmount(() => {
  disposed = true;
  if (tickTimer !== undefined) clearInterval(tickTimer);
});
</script>

<template>
  <section v-if="relevantDevices.length || pending.length || history.length || info || error" class="observation-inbox" aria-label="设备观察">
    <header>
      <AudioLines :size="18" aria-hidden="true" />
      <strong>设备观察</strong>
      <span>
        {{ readyPending.length ? `${readyPending.length} 段待核对` : collecting.length ? `${collecting.length} 段收集中` : '暂无待核对' }}
        <template v-if="readyPending.length && collecting.length"> · {{ collecting.length }} 段收集中</template>
      </span>
      <button class="icon-button" type="button" aria-label="刷新设备观察" :disabled="busy" @click="refresh"><RefreshCw :size="16" /></button>
    </header>
    <p v-if="error" role="alert" class="form-error">{{ error }}</p>
    <p v-if="info" role="status">{{ info }}</p>

    <details v-if="collecting.length" class="collecting-bar">
      <summary>正在收集 {{ collecting.length }} 段刚触发的哭声（安静 3 分钟后转为待核对）</summary>
      <div v-for="item in collecting" :key="item.id" class="row">
        <span>{{ stamp(item) }} · {{ detailLine(item) }} · {{ deviceName(item) }}</span>
        <button type="button" class="button button-ghost" :disabled="busy" @click="selectedId = item.id">提前处理</button>
      </div>
    </details>

    <div v-if="checkedItems.length >= 2" class="batch-bar batch-selected">
      <span>
        已选 {{ checkedItems.length }} 段<template v-if="batchSummary">（{{ batchSummary.spanText }} · {{ batchSummary.signalCount }} 次）</template>
      </span>
      <button type="button" class="button button-primary" :disabled="busy" @click="startBatchEdit">
        合并处理为一条
      </button>
      <button type="button" class="button button-secondary" :disabled="busy" @click="decideBatch('ignore')">
        批量忽略
      </button>
      <button type="button" class="button button-ghost" :disabled="busy" @click="clearChecked">
        取消选择
      </button>
    </div>

    <div v-else-if="matchedPairs.length > 1 || readyPending.length > 1" class="batch-bar">
      <button v-if="matchedPairs.length > 1" type="button" class="button button-primary" :disabled="busy" @click="batchLinkMatched">
        <Link2 :size="15" aria-hidden="true" /> 一键关联已匹配（{{ matchedPairs.length }} 段）
      </button>
      <button v-if="readyPending.length > 1" type="button" class="button button-ghost" :disabled="busy" @click="batchIgnoreAll">
        全部忽略（{{ pending.length }} 段）
      </button>
    </div>

    <div v-if="isBatchEditing && batchSummary" class="period-card batch-editor">
      <div class="period-head">
        <div class="period-meta">
          <strong>合并处理 {{ checkedItems.length }} 段 · {{ batchSummary.label }}</strong>
          <small>{{ batchSummary.detailText }} · 保存后仅生成 1 条正式记录，其余自动标记为已合并</small>
        </div>
        <button type="button" class="button button-ghost" :disabled="busy" @click="closeBatchEdit">收起</button>
      </div>
      <div class="reason-tabs" role="radiogroup" aria-label="合并核对原因">
        <button type="button" class="chip" :class="{ selected: mode === 'sleep' }" :aria-pressed="mode === 'sleep'" @click="mode = 'sleep'">
          醒来{{ canWake ? " · 推荐" : "" }}
        </button>
        <button type="button" class="chip" :class="{ selected: mode === 'feeding' }" :aria-pressed="mode === 'feeding'" @click="mode = 'feeding'">
          喂奶
        </button>
        <button type="button" class="chip" :class="{ selected: mode === 'diaper' }" :aria-pressed="mode === 'diaper'" @click="mode = 'diaper'">
          换尿布
        </button>
        <button type="button" class="chip" :class="{ selected: mode === 'note' }" :aria-pressed="mode === 'note'" @click="mode = 'note'">
          哭闹备注
        </button>
      </div>
      <div class="fields">
        <label>宝宝
          <select v-model="target" :disabled="busy">
            <option value="" disabled>选择宝宝</option>
            <option v-for="baby in profiles" :key="baby.id" :value="baby.id">{{ baby.name || '未命名宝宝' }}</option>
          </select>
        </label>
        <label>发生时间<input v-model="time" type="datetime-local" :disabled="busy" /></label>
      </div>
      <p v-if="mode === 'sleep' && canWake">确认后将结束{{ babyName }}当时进行中的睡眠。</p>
      <p v-else-if="mode === 'sleep'" class="hint-warn">{{ babyName }}此时无进行中的睡眠，可改选「喂奶」「换尿布」「哭闹备注」或直接关联下方手记。</p>
      <div v-else-if="mode === 'feeding'" class="fields">
        <label>喂养方式
          <select v-model="feedingMethod" :disabled="busy">
            <option value="bottle-formula">配方奶</option>
            <option value="bottle-breastmilk">瓶喂母乳</option>
            <option value="breast">亲喂</option>
            <option value="solid">辅食</option>
          </select>
        </label>
        <label v-if="feedingMethod === 'breast'">时长（分钟，可选）
          <input v-model="feedingMinutes" type="number" min="1" max="240" step="1" placeholder="例如：15" :disabled="busy" />
        </label>
        <label v-else>奶量（ml，可选）
          <input v-model="amountMl" type="number" min="1" max="1000" step="5" placeholder="例如：120" :disabled="busy" />
        </label>
      </div>
      <div v-else-if="mode === 'diaper'" class="reason-tabs" role="radiogroup" aria-label="尿布情况">
        <button type="button" class="chip" :class="{ selected: diaperKind === 'dirty' }" @click="diaperKind = 'dirty'">大便</button>
        <button type="button" class="chip" :class="{ selected: diaperKind === 'wet' }" @click="diaperKind = 'wet'">小便</button>
        <button type="button" class="chip" :class="{ selected: diaperKind === 'mixed' }" @click="diaperKind = 'mixed'">大小便都有</button>
      </div>
      <div v-else class="note-editor">
        <div class="reason-tabs">
          <button v-for="preset in NOTE_PRESETS" :key="preset" type="button" class="chip" :class="{ selected: noteText === preset || noteText.startsWith(`${preset}（`) }" @click="selectNotePreset(preset)">
            {{ preset }}
          </button>
        </div>
        <label>备注内容
          <input v-model="noteText" type="text" maxlength="200" placeholder="例如：闹觉安抚、肠胀气" :disabled="busy" />
        </label>
      </div>
      <div v-if="nearby.length" class="related">
        <small>前后 30 分钟内的手记 · 可一次全部关联到同一条</small>
        <div v-for="entry in nearby" :key="entry.id" class="row">
          <span>{{ entry.capturedAt.slice(11, 16) }} {{ describeCare(entry.care!) }}</span>
          <button type="button" class="button button-ghost" :disabled="busy || !entry.updatedAt" @click="decideBatch('merge', entry)">
            全部关联这条
          </button>
        </div>
      </div>
      <div class="row">
        <button type="button" class="button button-primary" :disabled="!canSubmit" @click="decideBatch('accept')">
          {{ primaryLabel }}
        </button>
        <button type="button" class="button button-secondary" :disabled="busy" @click="closeBatchEdit">取消</button>
      </div>
    </div>

    <div v-if="readyPending.length || (current && collecting.some(item => item.id === current?.id))" class="period-list">
      <article v-for="item in (current && collecting.some(c => c.id === current?.id) ? [current, ...readyPending] : readyPending)" :key="item.id" class="period-card" :class="{ active: current?.id === item.id }">
        <div class="period-head">
          <input
            v-if="pending.length > 1"
            class="pick-box"
            type="checkbox"
            :checked="checkedIds.includes(item.id)"
            :aria-label="`选择 ${stamp(item)}`"
            :disabled="busy"
            @change="toggleChecked(item.id)"
          />
          <div class="period-meta">
            <strong>{{ stamp(item) }} · {{ sound(item) }}</strong>
            <small>
              {{ deviceName(item) }}{{ item.room ? ` · ${item.room}` : '' }} · {{ detailLine(item) }}
            </small>
          </div>
          <button
            v-if="pending.length > 1"
            type="button"
            class="button button-ghost"
            :disabled="busy"
            @click="closeBatchEdit(); selectedId = item.id"
          >
            {{ !isBatchEditing && current?.id === item.id ? "当前处理" : "展开处理" }}
          </button>
        </div>

        <div v-if="quickMatch(item)" class="match-highlight">
          <span>
            <Link2 :size="14" aria-hidden="true" />
            前后 20 分钟已记：<strong>{{ quickMatch(item)!.capturedAt.slice(11, 16) }} {{ describeCare(quickMatch(item)!.care!) }}</strong>
          </span>
          <button
            type="button"
            class="button button-primary"
            :disabled="busy"
            @click="decide(item, 'merge', quickMatch(item)!)"
          >
            一键关联
          </button>
        </div>

        <template v-if="!isBatchEditing && current?.id === item.id && evidence">
          <p v-if="currentSuggestion" class="suggestion-hint">建议：{{ currentSuggestion.reason }}</p>
          <details>
            <summary>查看 {{ current.evidence.length }} 次原始信号</summary>
            <p v-for="signal in current.evidence" :key="signal.id">
              {{ (currentSummary?.deviceIds.length ?? 0) > 1 ? `${deviceLabel(signal.deviceId)} · ` : '' }}发生于 {{ observationTime(signal).replace("T", " ") }} · 收到于 {{ eventLocalTime(signal.receivedAt, signal.timeZone).replace("T", " ") }}
            </p>
          </details>

          <div class="reason-tabs" role="radiogroup" aria-label="核对原因">
            <button type="button" class="chip" :class="{ selected: mode === 'sleep' }" :aria-pressed="mode === 'sleep'" @click="mode = 'sleep'">
              醒来{{ currentSuggestion?.mode === 'sleep' ? " · 推荐" : "" }}
            </button>
            <button type="button" class="chip" :class="{ selected: mode === 'feeding' }" :aria-pressed="mode === 'feeding'" @click="mode = 'feeding'">
              喂奶{{ currentSuggestion?.mode === 'feeding' ? " · 推荐" : "" }}
            </button>
            <button type="button" class="chip" :class="{ selected: mode === 'diaper' }" :aria-pressed="mode === 'diaper'" @click="mode = 'diaper'">
              换尿布
            </button>
            <button type="button" class="chip" :class="{ selected: mode === 'note' }" :aria-pressed="mode === 'note'" @click="mode = 'note'">
              哭闹备注{{ currentSuggestion?.mode === 'note' ? " · 推荐" : "" }}
            </button>
          </div>

          <div class="fields">
            <label>宝宝
              <select v-model="target" :disabled="busy">
                <option value="" disabled>选择宝宝</option>
                <option v-for="baby in profiles" :key="baby.id" :value="baby.id">{{ baby.name || '未命名宝宝' }}</option>
              </select>
            </label>
            <label>发生时间<input v-model="time" type="datetime-local" :disabled="busy" /></label>
          </div>

          <p v-if="mode === 'sleep' && canWake">确认后将结束{{ babyName }}当时进行中的睡眠。</p>
          <p v-else-if="mode === 'sleep'" class="hint-warn">{{ babyName }}此时无进行中的睡眠，可改选「喂奶」「换尿布」「哭闹备注」或直接关联上方手记。</p>

          <div v-else-if="mode === 'feeding'" class="fields">
            <label>喂养方式
              <select v-model="feedingMethod" :disabled="busy">
                <option value="bottle-formula">配方奶</option>
                <option value="bottle-breastmilk">瓶喂母乳</option>
                <option value="breast">亲喂</option>
                <option value="solid">辅食</option>
              </select>
            </label>
            <label v-if="feedingMethod === 'breast'">时长（分钟，可选）
              <input v-model="feedingMinutes" type="number" min="1" max="240" step="1" placeholder="例如：15" :disabled="busy" />
            </label>
            <label v-else>奶量（ml，可选）
              <input v-model="amountMl" type="number" min="1" max="1000" step="5" placeholder="例如：120" :disabled="busy" />
            </label>
          </div>

          <div v-else-if="mode === 'diaper'" class="reason-tabs" role="radiogroup" aria-label="尿布情况">
            <button type="button" class="chip" :class="{ selected: diaperKind === 'dirty' }" @click="diaperKind = 'dirty'">大便</button>
            <button type="button" class="chip" :class="{ selected: diaperKind === 'wet' }" @click="diaperKind = 'wet'">小便</button>
            <button type="button" class="chip" :class="{ selected: diaperKind === 'mixed' }" @click="diaperKind = 'mixed'">大小便都有</button>
          </div>

          <div v-else class="note-editor">
            <div class="reason-tabs">
              <button v-for="preset in NOTE_PRESETS" :key="preset" type="button" class="chip" :class="{ selected: noteText === preset || noteText.startsWith(`${preset}（`) }" @click="selectNotePreset(preset)">
                {{ preset }}
              </button>
            </div>
            <label>备注内容
              <input v-model="noteText" type="text" maxlength="200" placeholder="例如：闹觉安抚、肠胀气" :disabled="busy" />
            </label>
          </div>

          <div v-if="nearby.length" class="related">
            <small>前后 30 分钟内的手记 · 关联不会新增重复记录</small>
            <div v-for="entry in nearby" :key="entry.id" class="row">
              <span>{{ entry.capturedAt.slice(11, 16) }} {{ describeCare(entry.care!) }}</span>
              <button v-if="!current.babyId || target === current.babyId" type="button" class="button button-ghost"
                :disabled="busy || !entry.updatedAt" @click="decide(current, 'merge', entry)">关联这条</button>
            </div>
          </div>

          <div class="row">
            <button type="button" class="button button-primary" :disabled="!canSubmit" @click="decide(current, 'accept')">
              {{ primaryLabel }}
            </button>
            <button type="button" class="button button-secondary" :disabled="busy" @click="decide(current, 'ignore')">忽略这段</button>
          </div>
        </template>
      </article>
      <small>5 分钟内的断续哭声与同宝宝/同房间多台设备的同一场哭声会自动合并；刚响起时先收集中，超过 20 分钟仍未处理再汇总提醒（每 60 分钟最多合并提醒一次，夜间免打扰静默）。</small>
    </div>

    <small v-if="relevantDevices.some(item => item.coverage === 'unknown')">部分设备没有心跳数据，无法确认持续在线。</small>
    <small v-for="gap in gaps" :key="gap.name + gap.from">
      {{ gap.name }} · {{ new Date(gap.from).toLocaleString() }} 至 {{ new Date(gap.to).toLocaleString() }} 缺少心跳
    </small>
    <details v-if="history.length">
      <summary>已处理的观察（{{ history.length }}）</summary>
      <div v-for="item in history" :key="item.id" class="row">
        <span>{{ stamp(item) }} · {{ statusText[item.status] }}</span>
        <button class="button button-ghost" type="button" :disabled="busy" @click="decide(item, 'undo')">撤销</button>
      </div>
    </details>
  </section>
</template>

<style scoped>
.observation-inbox, .period-list, .period-card, label, .related, .note-editor {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.observation-inbox { margin: 12px 0; padding: 10px 16px 14px; background: var(--surface); border: 1px solid var(--line); border-radius: 20px; }
header, .row, .batch-bar, .period-head, .reason-tabs, .match-highlight { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
header svg, summary { color: var(--accent); }
header span, small, label { font-size: 13px; color: var(--muted); }
header button { margin-left: auto; }
.period-meta { display: grid; gap: 2px; flex: 1 1 160px; min-width: 0; }
.row span { flex: 1 1 145px; }
.period-card { padding: 14px; background: var(--care-sleep-bg); color: var(--care-sleep-ink); border-radius: 14px; }
.period-card small, .period-card label, .period-card summary { color: inherit; }
.match-highlight { padding: 10px 12px; border-radius: 12px; background: var(--surface); color: var(--ink); border: 2px solid var(--accent); justify-content: space-between; }
.match-highlight span { display: inline-flex; align-items: center; gap: 6px; flex: 1 1 180px; font-size: 13px; flex-wrap: wrap; }
.chip { min-height: 38px; padding: 6px 12px; border-radius: 999px; border: 1px solid color-mix(in srgb, currentColor 25%, transparent); background: var(--surface); color: var(--ink); font: inherit; font-size: 13px; cursor: pointer; }
.chip.selected { background: var(--accent); color: #fff; border-color: var(--accent); font-weight: 600; }
.collecting-bar { padding: 8px 12px; border-radius: 12px; background: var(--tint); color: var(--muted); }
.collecting-bar summary { color: var(--muted); padding: 4px 0; min-height: 32px; font-size: 13px; }
.batch-selected { padding: 8px 12px; border-radius: 12px; background: var(--tint); font-size: 13px; }
.batch-selected span { flex: 1 1 140px; font-weight: 600; color: var(--ink); }
.batch-editor { border: 2px solid var(--accent); }
.pick-box { width: 20px; height: 20px; min-height: 20px; flex: 0 0 20px; accent-color: var(--accent); cursor: pointer; }
.suggestion-hint { font-size: 13px; opacity: 0.92; padding: 6px 10px; border-radius: 10px; background: color-mix(in srgb, var(--surface) 60%, transparent); }
.hint-warn { font-size: 13px; opacity: 0.9; }
summary { cursor: pointer; min-height: 44px; padding: 11px 0; }
p, .row, summary { font-size: 14px; margin: 0; }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 205px), 1fr)); gap: 10px; }
input, select { min-height: 44px; width: 100%; min-width: 0; font-size: 16px; color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 6px 8px; }
.related { padding: 10px; background: var(--surface); color: var(--ink); border-radius: 12px; }
.button { min-height: 44px; max-width: 100%; white-space: normal; }
</style>
