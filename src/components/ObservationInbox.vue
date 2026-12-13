<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { AudioLines, RefreshCw } from "@lucide/vue";
import { describeCare } from "../domain/care-records";
import { createId } from "../domain/id";
import { eventLocalTime, nearbyEntries, observationTime, reviewRequest } from "../domain/observation-review";
import type { ObservationCandidate, ObservationDecision, ObservationDevice } from "../domain/observations";
import { SyncApiError, syncApiRequest, syncState } from "../lib/sync-service";
import { useObservationLive } from "../lib/observation-live";
import type { BabyProfile, GrowthEntry } from "../types";

const props = defineProps<{
  babyId: string;
  profiles: BabyProfile[];
  entries: GrowthEntry[];
  sync: () => Promise<void>;
}>();
const devices = ref<ObservationDevice[]>([]);
const items = ref<ObservationCandidate[]>([]);
const selectedId = ref("");
const target = ref("");
const time = ref("");
const loading = ref(false);
const saving = ref(false);
const error = ref("");
const info = ref("");
const busy = computed(() => loading.value || saving.value);
const pending = computed(() => items.value.filter(item => item.status === "pending" && item.evidence.length));
const history = computed(() => items.value.filter(item =>
  ["accepted", "merged", "ignored"].includes(item.status) && item.evidence.length));
const current = computed(() => pending.value.find(item => item.id === selectedId.value) ?? pending.value[0]);
const evidence = computed(() => current.value?.evidence[0]);
const device = computed(() => devices.value.find(item => item.id === evidence.value?.deviceId));
const nearby = computed(() => nearbyEntries(props.entries, target.value, time.value));
const relevantDevices = computed(() => devices.value.filter(device =>
  device.status === "active" && (!device.babyId || device.babyId === props.babyId)));
const gaps = computed(() => relevantDevices.value.flatMap(device => device.gaps.map(gap => ({ ...gap, name: device.name })))
  .sort((left, right) => Date.parse(right.to) - Date.parse(left.to)).slice(0, 3));
const statusText = { accepted: "已确认醒来", merged: "已关联手记", ignored: "已忽略", pending: "待核对", undone: "已撤销", expired: "已过期" };
const stamp = (item: ObservationCandidate) => observationTime(item.evidence[0]!).replace("T", " ");
const sound = (item: ObservationCandidate) => item.evidence[0]?.data?.sound === "cry" ? "疑似哭声" : "环境声响";
const babyName = computed(() => props.profiles.find(baby => baby.id === target.value)?.name || "所选宝宝");
let disposed = false;
let refreshPending = false;
let retry: { key: string; operationId: string } | undefined;
const live = useObservationLive();
const revisions = computed(() => live.snapshot.value === null ? null : JSON.stringify(
  live.snapshot.value.devices.map(device => [device.id, device.revision] as const).sort(([left], [right]) => left.localeCompare(right)),
));

watch(() => current.value?.id, (id, old) => {
  if (id === old) return;
  target.value = current.value?.babyId ?? "";
  time.value = evidence.value ? observationTime(evidence.value) : "";
});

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
    if (!disposed) items.value = response.candidates;
  } catch (cause) {
    if (devices.value.length || !(cause instanceof SyncApiError)) {
      error.value = cause instanceof Error ? cause.message : "设备观察刷新失败。";
    }
  } finally {
    loading.value = false;
    if (refreshPending) void refresh();
  }
}

async function decide(item: ObservationCandidate, decision: ObservationDecision, entry?: GrowthEntry) {
  if (busy.value || disposed) return;
  error.value = "";
  info.value = "";
  saving.value = true;
  let reload = false;
  try {
    const request = reviewRequest(item, decision, target.value, time.value, "", entry);
    const key = JSON.stringify([item.id, request]);
    if (retry?.key !== key) retry = { key, operationId: createId() };
    request.operationId = retry.operationId;
    const result = await syncApiRequest<{ candidate: ObservationCandidate; syncNow: number | null }>(
      "POST", `/sync/observations/candidates/${encodeURIComponent(item.id)}/resolve`, request,
    );
    if (disposed) return;
    retry = undefined;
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

watch(revisions, value => { if (value !== null) void refresh(); });
watch(live.connected, value => { if (value && refreshPending) void refresh(); });
onMounted(() => {
  void refresh();
});
onBeforeUnmount(() => {
  disposed = true;
});
</script>

<template>
  <section v-if="relevantDevices.length || pending.length || history.length || info || error" class="observation-inbox" aria-label="设备观察">
    <header>
      <AudioLines :size="18" aria-hidden="true" />
      <strong>设备观察</strong>
      <span>{{ pending.length ? `${pending.length} 段待核对` : '暂无待核对' }}</span>
      <button class="icon-button" type="button" aria-label="刷新设备观察" :disabled="busy" @click="refresh"><RefreshCw :size="16" /></button>
    </header>
    <p v-if="error" role="alert" class="form-error">{{ error }}</p>
    <p v-if="info" role="status">{{ info }}</p>
    <article v-if="current && evidence">
      <label v-if="pending.length > 1">核对时段
        <select :value="current.id" :disabled="busy" @change="selectedId = ($event.target as HTMLSelectElement).value">
          <option v-for="item in pending" :key="item.id" :value="item.id">{{ stamp(item) }} · {{ sound(item) }}{{ item.room ? ` · ${item.room}` : "" }}</option>
        </select>
      </label>
      <strong>{{ stamp(current) }} · {{ sound(current) }}</strong>
      <small>{{ device?.name || '设备' }}{{ current.room ? ` · ${current.room}` : '' }} · {{ evidence.timeZone }} · 尚未计入夜醒</small>
      <details>
        <summary>查看 {{ current.evidence.length }} 次信号</summary>
        <p v-for="signal in current.evidence" :key="signal.id">
          发生于 {{ observationTime(signal).replace("T", " ") }} · 收到于 {{ eventLocalTime(signal.receivedAt, signal.timeZone).replace("T", " ") }}
        </p>
      </details>
      <div class="fields">
        <label>宝宝
          <select v-model="target" :disabled="busy">
            <option value="" disabled>选择宝宝</option>
            <option v-for="baby in profiles" :key="baby.id" :value="baby.id">{{ baby.name || '未命名宝宝' }}</option>
          </select>
        </label>
        <label>醒来时间<input v-model="time" type="datetime-local" :disabled="busy" /></label>
      </div>
      <p v-if="target">确认后将结束{{ babyName }}当时进行中的睡眠。</p>
      <div v-if="nearby.length" class="related">
        <small>前后 30 分钟内的记录 · 关联不会新增记录</small>
        <div v-for="entry in nearby" :key="entry.id" class="row">
          <span>{{ entry.capturedAt.slice(11, 16) }} {{ describeCare(entry.care!) }}</span>
          <button v-if="!current.babyId || target === current.babyId" type="button" class="button button-ghost"
            :disabled="busy || !entry.updatedAt" @click="decide(current, 'merge', entry)">关联这条</button>
        </div>
      </div>
      <div class="row">
        <button type="button" class="button button-primary" :disabled="busy || !time || !target" @click="decide(current, 'accept')">
          {{ current.babyId && current.babyId !== target ? `改为${babyName}并确认` : "确认醒来" }}
        </button>
        <button type="button" class="button button-secondary" :disabled="busy" @click="decide(current, 'ignore')">忽略这段</button>
      </div>
    </article>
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
.observation-inbox, article, label, .related {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.observation-inbox { margin: 12px 0; padding: 10px 16px 14px; background: var(--surface); border: 1px solid var(--line); border-radius: 20px; }
header, .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
header svg, summary { color: var(--accent); }
header span, small, label { font-size: 13px; color: var(--muted); }
header button { margin-left: auto; }
.row span { flex: 1 1 145px; }
article { padding: 14px; background: var(--care-sleep-bg); color: var(--care-sleep-ink); border-radius: 14px; }
article small, article label, article summary { color: inherit; }
summary { cursor: pointer; min-height: 44px; padding: 11px 0; }
p, .row, summary { font-size: 14px; margin: 0; }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 205px), 1fr)); gap: 10px; }
input, select { min-height: 44px; width: 100%; min-width: 0; font-size: 16px; color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 6px; }
.related { padding: 10px; background: var(--surface); color: var(--ink); border-radius: 12px; }
.button { min-height: 44px; max-width: 100%; white-space: normal; }
</style>
