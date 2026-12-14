<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import type { ObservationDevice } from "../domain/observations";
import { SyncApiError, syncApiRequest } from "../lib/sync-service";
import { useObservationLive } from "../lib/observation-live";
import DeviceConnection from "./DeviceConnection.vue";
import type { BabyProfile } from "../types";

const props = defineProps<{ babyId: string; profiles: BabyProfile[] }>();

type BindingKind = "baby" | "room";
type DeviceResult = { device: ObservationDevice; token?: string };

const devices = ref<ObservationDevice[]>([]);
const { snapshot, connected, refresh: poll } = useObservationLive();
const latest = computed(() => new Map(snapshot.value?.devices.map(device => [device.id, device])));
const revision = computed(() => JSON.stringify(snapshot.value?.devices.map(device => [device.id, device.revision])));
const loaded = ref(false);
const busy = ref(false);
const error = ref("");
const notice = ref("");
const credential = ref<{ id: string; name: string; token: string; bindingVersion: number } | null>(null);
const revealed = reactive<Record<string, { open: boolean; token: string | null; loaded: boolean; loading: boolean }>>({});
const pairing = reactive({ name: "", kind: "baby" as BindingKind, babyId: props.babyId, room: "", heartbeatSeconds: "" });
const editingId = ref("");
const binding = reactive({ kind: "baby" as BindingKind, babyId: "", room: "" });
const endpoint = typeof window === "undefined" ? "/sync/observations" : `${window.location.origin}/sync/observations`;
let mounted = true;
let queued = false;

watch(revision, () => {
  if (!snapshot.value) return;
  if (busy.value) queued = true;
  else void refresh(true);
});

watch(busy, working => {
  if (!working && queued && mounted) {
    queued = false;
    void refresh(true);
  }
});

const profilesWithIds = computed(() => props.profiles.filter((profile): profile is BabyProfile & { id: string } => Boolean(profile.id)));
const heartbeatMs = computed(() => pairing.heartbeatSeconds === "" ? null : Number(pairing.heartbeatSeconds) * 1000);
const validPairing = computed(() => {
  const interval = heartbeatMs.value;
  return Boolean(pairing.name.trim()) && validBinding(pairing) &&
    (interval === null || (Number.isInteger(interval / 1000) && interval >= 10_000 && interval <= 86_400_000));
});
const reportExample = computed(() => `{
  "eventId": "event-unique-001",
  "bindingVersion": ${credential.value?.bindingVersion ?? 1},
  "kind": "sound",
  "occurredAt": "2026-12-12T22:10:00+08:00",
  "timeZone": "Asia/Shanghai",
  "data": { "sound": "cry" }
}`);

watch(() => props.babyId, (id) => { pairing.babyId = id; });
onMounted(() => { void refresh(); });
onBeforeUnmount(() => {
  mounted = false;
  credential.value = null;
  for (const key of Object.keys(revealed)) delete revealed[key];
});

function validBinding(value: { kind: BindingKind; babyId: string; room: string }) {
  return value.kind === "baby"
    ? profilesWithIds.value.some((profile) => profile.id === value.babyId)
    : Boolean(value.room.trim()) && value.room.trim().length <= 100;
}

function bindingBody(value: { kind: BindingKind; babyId: string; room: string }) {
  return value.kind === "baby" ? { babyId: value.babyId, room: null } : { babyId: null, room: value.room.trim() };
}

function failure(cause: unknown, uncertain = "") {
  const message = cause instanceof Error ? cause.message : "操作失败，请稍后重试。";
  return uncertain && (!(cause instanceof SyncApiError) || cause.outcome === "unknown") ? `${message} ${uncertain}` : message;
}

let listSeq = 0;
async function refresh(background = false) {
  if (busy.value) return;
  const seq = ++listSeq;
  if (!background) {
    busy.value = true;
    error.value = "";
    void poll();
  }
  try {
    const result = await syncApiRequest<{ devices: ObservationDevice[] }>("GET", "/sync/observations/devices");
    if (mounted && seq === listSeq) {
      devices.value = result.devices;
      loaded.value = true;
      if (credential.value && !devices.value.some(item => item.id === credential.value?.id &&
          item.bindingVersion === credential.value.bindingVersion && item.status === "active")) credential.value = null;
    }
  } catch (cause) {
    if (mounted && seq === listSeq) error.value = failure(cause);
  } finally {
    if (mounted && !background) busy.value = false;
  }
}

function saveDevice(result: DeviceResult) {
  ++listSeq;
  devices.value = [result.device, ...devices.value.filter((device) => device.id !== result.device.id)];
  delete revealed[result.device.id];
  if (result.token) credential.value = { id: result.device.id, name: result.device.name, token: result.token, bindingVersion: result.device.bindingVersion };
  void poll();
}

async function pair() {
  if (busy.value || credential.value || !validPairing.value) return;
  busy.value = true;
  error.value = "";
  notice.value = "";
  try {
    const result = await syncApiRequest<DeviceResult>("POST", "/sync/observations/devices", {
      name: pairing.name.trim(), ...bindingBody(pairing), heartbeatIntervalMs: heartbeatMs.value,
    });
    if (!mounted) return;
    saveDevice(result);
    pairing.name = "";
    notice.value = "配对已创建。iPhone 请直接点设备卡片里的安装按钮，无需手填凭证。";
  } catch (cause) {
    if (mounted) error.value = failure(cause, "配对可能已成功，但凭证无法找回；请刷新列表，撤销可能创建的设备后重新配对。 ");
  } finally {
    if (mounted) busy.value = false;
  }
}

function startBinding(device: ObservationDevice) {
  editingId.value = device.id;
  binding.kind = device.room !== null ? "room" : "baby";
  binding.babyId = device.babyId ?? props.babyId;
  binding.room = device.room ?? "";
  error.value = "";
  notice.value = "";
}

async function update(device: ObservationDevice, body: Record<string, unknown>, action: "binding" | "status") {
  if (busy.value || credential.value) return;
  busy.value = true;
  error.value = "";
  notice.value = "";
  try {
    const result = await syncApiRequest<DeviceResult>("PATCH", `/sync/observations/devices/${encodeURIComponent(device.id)}`, body);
    if (!mounted) return;
    saveDevice(result);
    editingId.value = "";
    notice.value = action === "binding"
      ? result.token ? "换绑成功，旧凭证已失效，请保存新凭证。" : "绑定没有变化，凭证保持不变。"
      : "设备状态已更新。";
  } catch (cause) {
    if (mounted) error.value = failure(cause, action === "binding"
      ? "换绑可能已成功，新凭证可能无法找回；请刷新检查，必要时撤销并重新配对。"
      : "状态可能已变化，请刷新后检查。");
  } finally {
    if (mounted) busy.value = false;
  }
}

function changeStatus(device: ObservationDevice, status: "active" | "paused" | "revoked") {
  if (status === "paused" && latest.value.get(device.id)?.installed &&
      !window.confirm("暂停会停用此 iPhone 的上报凭证，恢复后需重新安装快捷指令。确定暂停？")) return;
  if (status === "revoked" && !window.confirm(`确定撤销「${device.name}」？撤销后设备不能再上报，需要重新配对。`)) return;
  void update(device, { status }, "status");
}

async function removeDevice(device: ObservationDevice) {
  if (busy.value || device.status !== "revoked") return;
  if (!window.confirm(`确定永久删除已撤销设备「${device.name}」？设备记录和关联的未核对观察将被移除，已确认的照护记录会保留。`)) return;
  busy.value = true;
  error.value = "";
  notice.value = "";
  try {
    await syncApiRequest<{ deleted: boolean; id: string }>("DELETE", `/sync/observations/devices/${encodeURIComponent(device.id)}`);
    if (!mounted) return;
    devices.value = devices.value.filter((item) => item.id !== device.id);
    delete revealed[device.id];
    if (credential.value?.id === device.id) credential.value = null;
    notice.value = `已删除撤销设备「${device.name}」。`;
    void poll();
  } catch (cause) {
    if (mounted) error.value = failure(cause, "删除可能已执行，请刷新列表检查。");
  } finally {
    if (mounted) busy.value = false;
  }
}

async function fetchDeviceToken(device: ObservationDevice) {
  const state = (revealed[device.id] ??= { open: false, token: null, loaded: false, loading: false });
  if (state.loaded && state.token) return state.token;
  state.loading = true;
  error.value = "";
  try {
    const result = await syncApiRequest<{ token: string | null; bindingVersion: number }>(
      "GET", `/sync/observations/devices/${encodeURIComponent(device.id)}/credential`,
    );
    if (!mounted) return null;
    state.token = result.token;
    state.loaded = true;
    return result.token;
  } catch (cause) {
    if (mounted) error.value = failure(cause);
    return null;
  } finally {
    if (mounted) state.loading = false;
  }
}

async function toggleDeviceToken(device: ObservationDevice) {
  const state = (revealed[device.id] ??= { open: false, token: null, loaded: false, loading: false });
  if (state.open) {
    state.open = false;
    state.token = null;
    state.loaded = false;
    return;
  }
  await fetchDeviceToken(device);
  if (mounted && state.loaded) state.open = true;
}

async function copyDeviceToken(device: ObservationDevice) {
  const token = await fetchDeviceToken(device);
  if (!mounted) return;
  if (!token) {
    const state = revealed[device.id];
    if (state) state.open = true;
    error.value = "该旧设备未保存可查看的通用授权码，请点「重新生成」获取新授权码。";
    return;
  }
  try {
    await navigator.clipboard.writeText(token);
    if (mounted) notice.value = `已复制「${device.name}」的通用设备授权码。`;
  } catch {
    const state = revealed[device.id];
    if (state) state.open = true;
    if (mounted) error.value = "复制失败，请从下方手动选中并复制。";
  }
}

async function rotateToken(device: ObservationDevice) {
  if (busy.value || !window.confirm(`确定重新生成「${device.name}」的通用设备授权码？旧授权码会立即失效（不影响 iPhone 快捷指令凭证）。`)) return;
  const state = (revealed[device.id] ??= { open: false, token: null, loaded: false, loading: false });
  state.loading = true;
  error.value = "";
  notice.value = "";
  try {
    const result = await syncApiRequest<{ token: string; bindingVersion: number }>(
      "POST", `/sync/observations/devices/${encodeURIComponent(device.id)}/credential/rotate`, {},
    );
    if (!mounted) return;
    state.token = result.token;
    state.loaded = true;
    state.open = true;
    notice.value = `已为「${device.name}」生成新的通用设备授权码，旧码已失效。`;
  } catch (cause) {
    if (mounted) error.value = failure(cause);
  } finally {
    if (mounted) state.loading = false;
  }
}

async function cleanup() {
  if (busy.value || !window.confirm("清理超过 90 天的观察证据？关联的待核对候选会过期，已确认的照护记录保留，此操作无法撤销。")) return;
  busy.value = true;
  error.value = "";
  notice.value = "";
  try {
    const result = await syncApiRequest<{ cleared: number }>("POST", "/sync/observations/cleanup");
    if (mounted) notice.value = `已清理 ${result.cleared} 条过期观察证据，请刷新设备状态。`;
  } catch (cause) {
    if (mounted) error.value = failure(cause, "清理可能已执行，请稍后刷新检查。");
  } finally {
    if (mounted) busy.value = false;
  }
}

async function copyCredential() {
  if (!credential.value) return;
  try {
    await navigator.clipboard.writeText(credential.value.token);
    if (mounted) notice.value = "凭证已复制，请粘贴到采集设备的安全配置中。";
  } catch {
    if (mounted) error.value = "复制失败，请手动选中并复制凭证。";
  }
}

function formatTime(value: string | null) {
  if (!value) return "暂无";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "时间无效" : date.toLocaleString();
}

function bindingLabel(device: ObservationDevice) {
  if (device.room !== null) return `房间：${device.room}`;
  if (device.babyId) return `宝宝：${props.profiles.find((profile) => profile.id === device.babyId)?.name || "未找到档案"}`;
  return "未绑定，请重新绑定";
}

function skewLabel(value: number | null) {
  if (value === null) return "暂无";
  const seconds = Math.round(Math.abs(value) / 1000);
  return seconds === 0 ? "约 0 秒" : `约 ${seconds} 秒（设备时间${value > 0 ? "偏早" : "偏晚"}，含网络延迟）`;
}
</script>

<template>
  <section class="observation-devices" aria-labelledby="observation-devices-heading">
    <div class="heading">
      <div>
        <p class="eyebrow">设备观察</p>
        <h2 id="observation-devices-heading" class="section-heading">设备配对与管理</h2>
        <p class="muted">设备上报仅形成待核对观察，不会直接写入照护记录。</p>
      </div>
      <button class="button button-secondary" type="button" :disabled="busy" @click="refresh()">刷新</button>
    </div>
    <div class="live-state" :class="{ connected }">
      <span aria-hidden="true"></span>
      {{ connected ? "接收状态每 3 秒刷新" : snapshot ? "连接中断，当前显示上次状态" : "正在连接家庭服务器" }}
    </div>

    <p v-if="error" class="message error" role="alert">{{ error }}</p>
    <p v-if="notice" class="message" role="status">{{ notice }}</p>

    <div v-if="credential" class="credential" aria-live="polite">
      <strong>{{ credential.name }}的通用设备凭证</strong>
      <p>设备 ID：<code>{{ credential.id }}</code></p>
      <p>用于命令行或自定义设备上报；iPhone 请直接点下方设备卡片的「一键安装 iPhone 快捷指令」或「安装配置」，不要把此码填入 iPhone 快捷指令。关闭后仍可在设备详情中按需查看或复制。</p>
      <label class="field"><span>通用设备凭证</span><textarea :value="credential.token" readonly rows="2" spellcheck="false" @focus="($event.target as HTMLTextAreaElement).select()" /></label>
      <p>绑定版本：{{ credential.bindingVersion }}</p>
      <div class="actions">
        <button class="button button-secondary" type="button" @click="copyCredential">复制凭证</button>
        <button class="button button-ghost" type="button" @click="credential = null">关闭</button>
      </div>
    </div>

    <details class="panel" :open="!devices.length && loaded">
      <summary>配对新设备</summary>
      <form class="form" @submit.prevent="pair">
        <label class="field"><span>设备名称</span><input v-model="pairing.name" maxlength="100" required placeholder="例如：卧室声音传感器" /></label>
        <label class="field"><span>绑定到</span><select v-model="pairing.kind"><option value="baby">宝宝</option><option value="room">房间</option></select></label>
        <label v-if="pairing.kind === 'baby'" class="field"><span>宝宝</span><select v-model="pairing.babyId" required><option value="" disabled>选择宝宝</option><option v-for="profile in profilesWithIds" :key="profile.id" :value="profile.id">{{ profile.name || '未命名宝宝' }}</option></select></label>
        <label v-else class="field"><span>房间名称</span><input v-model="pairing.room" maxlength="100" required placeholder="例如：卧室" /></label>
        <label class="field"><span>心跳间隔（秒，可选）</span><input v-model="pairing.heartbeatSeconds" type="number" min="10" max="86400" step="1" placeholder="不支持心跳可留空" /></label>
        <p class="muted">iPhone 快捷指令请留空。支持心跳的设备可填 10–86400 秒。</p>
        <button class="button button-primary" type="submit" :disabled="busy || !!credential || !validPairing">配对设备</button>
      </form>
    </details>

    <details class="panel">
      <summary>其他设备上报说明</summary>
      <div class="instructions">
        <p>上报地址：<code>{{ endpoint }}</code></p>
        <p>使用 POST，设置 <code>Content-Type: application/json</code> 和 <code>Authorization: Bearer 设备凭证</code>。仅接收结构化摘要，不接收录音、照片或视频。</p>
        <p>每次事件使用唯一 eventId（字母、数字、下划线或连字符，最多 128 字符），重试时保持编号和内容不变；bindingVersion 填设备当前绑定版本。occurredAt 需要时区偏移，timeZone 使用 IANA 时区。</p>
        <pre>{{ reportExample }}</pre>
        <p>声音类型可为 cry 或 other。心跳将 kind 改为 heartbeat 并省略 data。测试时使用 kind 为 test、eventId 为页面生成的测试编号、省略 data。测试仅产生回执，不进入照护记录。</p>
      </div>
    </details>

    <div class="device-list">
      <p v-if="!loaded && busy" class="muted">正在读取设备…</p>
      <p v-else-if="loaded && !devices.length" class="muted">还没有配对设备。</p>
      <article v-for="device in devices" :key="device.id" class="device panel">
        <div class="device-heading"><strong>{{ device.name }}</strong><span class="pill">{{ device.status === 'active' ? '使用中' : device.status === 'paused' ? '已暂停' : '已撤销' }}</span></div>
        <p>{{ bindingLabel(device) }} · 绑定版本 {{ device.bindingVersion }}</p>
        <DeviceConnection v-if="device.status !== 'revoked'" :key="`${device.id}:${device.bindingVersion}`"
          :device="device" :live="latest.get(device.id)" :connected="connected" :server-time="snapshot?.serverTime"
          :disabled="busy" @refresh="poll" />
        <details class="device-details">
        <summary>设备详情、授权码与心跳</summary>
        <p>设备 ID：<code>{{ device.id }}</code></p>
        <div v-if="device.status !== 'revoked'" class="token-box">
          <p>通用设备授权码：<code>{{ revealed[device.id]?.open ? (revealed[device.id]?.token ?? "旧设备未留存，请点重新生成") : "••••••••••••••••" }}</code></p>
          <div class="actions">
            <button class="button button-ghost" type="button" :disabled="busy || revealed[device.id]?.loading" @click="toggleDeviceToken(device)">
              {{ revealed[device.id]?.loading ? "读取中…" : revealed[device.id]?.open ? "隐藏授权码" : "查看授权码" }}
            </button>
            <button class="button button-ghost" type="button" :disabled="busy || revealed[device.id]?.loading" @click="copyDeviceToken(device)">复制授权码</button>
            <button class="button button-ghost" type="button" :disabled="busy || revealed[device.id]?.loading" @click="rotateToken(device)">重新生成</button>
          </div>
        </div>
        <p>最近上报：{{ formatTime(device.lastEventAt) }} · 最近心跳：{{ formatTime(device.lastHeartbeatAt) }}</p>
        <p>心跳间隔：{{ device.heartbeatIntervalMs === null ? '未配置' : `${device.heartbeatIntervalMs / 1000} 秒` }} · 覆盖：{{ device.coverage === 'unknown' ? '未知' : device.coverage === 'interrupted' ? '当前有缺口' : '最近心跳正常' }}</p>
        <p>时钟差：{{ skewLabel(device.clockSkewMs) }}</p>
        <div v-if="device.gaps.length" class="gaps"><strong>覆盖缺口</strong><ul><li v-for="gap in device.gaps" :key="`${gap.from}-${gap.to}`">{{ formatTime(gap.from) }} 至 {{ formatTime(gap.to) }}</li></ul><p>缺口内的情况未知，不能视为没有事件。</p></div>
        </details>
        <div v-if="device.status !== 'revoked'" class="actions">
          <button class="button button-secondary" type="button" :disabled="busy || !!credential" @click="changeStatus(device, device.status === 'active' ? 'paused' : 'active')">{{ device.status === 'active' ? '暂停' : '恢复' }}</button>
          <button class="button button-secondary" type="button" :disabled="busy || !!credential" @click="startBinding(device)">换绑</button>
          <button class="button button-ghost danger" type="button" :disabled="busy || !!credential" @click="changeStatus(device, 'revoked')">撤销设备</button>
        </div>
        <div v-else class="actions">
          <button class="button button-ghost danger" type="button" :disabled="busy" @click="removeDevice(device)">删除设备</button>
        </div>
        <form v-if="editingId === device.id && device.status !== 'revoked'" class="form binding-form" @submit.prevent="update(device, bindingBody(binding), 'binding')">
          <strong>换绑设备</strong>
          <p class="muted">更换绑定目标会使旧凭证失效，生成的新凭证只显示一次。</p>
          <label class="field"><span>绑定到</span><select v-model="binding.kind"><option value="baby">宝宝</option><option value="room">房间</option></select></label>
          <label v-if="binding.kind === 'baby'" class="field"><span>宝宝</span><select v-model="binding.babyId" required><option value="" disabled>选择宝宝</option><option v-for="profile in profilesWithIds" :key="profile.id" :value="profile.id">{{ profile.name || '未命名宝宝' }}</option></select></label>
          <label v-else class="field"><span>房间名称</span><input v-model="binding.room" maxlength="100" required /></label>
          <div class="actions"><button class="button button-primary" type="submit" :disabled="busy || !!credential || !validBinding(binding)">确认换绑</button><button class="button button-ghost" type="button" :disabled="busy" @click="editingId = ''">取消</button></div>
        </form>
      </article>
    </div>

    <div class="cleanup panel"><div><strong>清理过期观察证据</strong><p class="muted">清理超过 90 天的观察证据，关联的待核对候选会过期；保留去重信息和已确认的照护记录。</p></div><button class="button button-secondary" type="button" :disabled="busy" @click="cleanup">清理过期证据</button></div>
  </section>
</template>

<style scoped>
.observation-devices { display: grid; gap: 14px; margin-top: 30px; min-width: 0; }
.heading, .device-heading, .cleanup { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
.heading > div, .cleanup > div { min-width: 0; }
.heading .muted, .cleanup .muted { margin-top: 5px; }
.panel { min-width: 0; padding: 16px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); }
summary { cursor: pointer; font-weight: 600; min-height: 44px; padding-top: 10px; }
.live-state { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--muted); }
.live-state span { background: var(--muted); width: 8px; height: 8px; border-radius: 50%; }
.live-state.connected span { background: #419366; }
.device-details { font-size: 13px; border-top: 1px solid var(--line); }
.token-box { display: grid; gap: 6px; padding: 10px; margin: 6px 0; border-radius: 10px; background: var(--tint); }
.device, .device-heading, .device-details code { overflow-wrap: anywhere; min-width: 0; }
.form, .instructions, .device-list { display: grid; gap: 12px; }
.form, .instructions { margin-top: 14px; }
.field { display: grid; gap: 6px; min-width: 0; color: var(--muted); font-size: 13px; font-weight: 500; }
.field :is(input, select, textarea) { width: 100%; min-width: 0; min-height: 44px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 11px; background: var(--bg); color: var(--ink); font: inherit; font-size: 16px; }
.field :is(input, select, textarea):focus { outline: 3px solid color-mix(in srgb, var(--accent) 28%, transparent); border-color: var(--accent); }
.actions { display: flex; flex-wrap: wrap; gap: 8px; }
.device { display: grid; gap: 8px; }
.device p, .instructions, .cleanup p, .credential p, .form .muted, .gaps { font-size: 13px; line-height: 1.6; }
.device p, .instructions p, .credential p { margin: 0; }
.binding-form { padding-top: 14px; border-top: 1px solid var(--line); }
.gaps { padding: 10px; border-radius: 10px; background: var(--danger-bg); color: var(--danger-ink); }
.gaps ul { margin: 4px 0; padding-left: 20px; }
.credential, .message { padding: 12px 14px; border-radius: 12px; background: var(--sage); color: var(--sage-ink); overflow-wrap: anywhere; }
.credential { display: grid; gap: 10px; }
.message.error { background: var(--danger-bg); color: var(--danger-ink); }
.instructions code { overflow-wrap: anywhere; }
.instructions pre { max-width: 100%; overflow-x: auto; padding: 12px; border-radius: 10px; background: var(--bg); color: var(--ink); font-size: 12px; }
.danger { color: var(--danger); }
@media (max-width: 430px) {
  .heading, .cleanup { align-items: flex-start; flex-wrap: wrap; }
  .heading > div, .cleanup > div { flex: 1 1 100%; }
  .actions .button { flex: 1 1 auto; }
}
</style>
