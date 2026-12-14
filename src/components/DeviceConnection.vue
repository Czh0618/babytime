<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { CheckCircle2, Smartphone, Radio } from "@lucide/vue";
import type { ObservationDevice, ObservationLiveDevice } from "../domain/observations";
import { createId } from "../domain/id";
import {
  configurationText, probeDuration, shortcutAsset, shortcutTestLink, testResult, type ConnectionProbe,
} from "../domain/iphone-shortcut";
import { syncApiRequest } from "../lib/sync-service";

const props = defineProps<{
  device: ObservationDevice;
  live?: ObservationLiveDevice;
  connected: boolean;
  serverTime?: string;
  disabled: boolean;
}>();
const emit = defineEmits<{ refresh: [] }>();
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const installing = ref(false);
const loadingConfig = ref(false);
const setup = ref<{ text: string; activated: boolean; expiresAt: string | null }>();
const showConfig = ref(false);
const message = ref("");
const error = ref("");
const probe = ref<ConnectionProbe>();
const nextTestId = ref(`test-${createId()}`);
const storageKey = `babytime.probe.${props.device.id}`;
const time = (value: string) => new Date(value).toLocaleString("zh-CN", { hour12: false });
const active = computed(() => props.device.status === "active" &&
  (!props.live || (props.live.status === "active" && props.live.bindingVersion === props.device.bindingVersion)));
const serverNow = computed(() => props.serverTime ? Date.parse(props.serverTime) : Date.now());
const result = computed(() => probe.value ? testResult(probe.value, props.live, props.connected, serverNow.value) : null);
const seconds = computed(() => probe.value ? Math.ceil(Math.max(0, probe.value.startedAt + probeDuration - serverNow.value) / 1000) : 0);
const locked = computed(() => installing.value || loadingConfig.value || props.disabled || !active.value);
let disposed = false;

try {
  const stored = JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
  if (stored?.deviceId === props.device.id && stored.bindingVersion === props.device.bindingVersion &&
      typeof stored.id === "string" && Number.isFinite(stored.startedAt)) probe.value = stored;
} catch {}

function clearSetup() {
  setup.value = undefined;
  showConfig.value = false;
}

watch(active, enabled => {
  if (!enabled) {
    clearSetup();
    probe.value = undefined;
    message.value = "";
    try { sessionStorage.removeItem(storageKey); } catch {}
  }
});
watch(serverNow, now => {
  if (setup.value?.expiresAt && now >= Date.parse(setup.value.expiresAt)) {
    clearSetup();
    message.value = props.live?.installed ? "" : "配置已过期，请重新生成或重新安装。";
  }
});
watch(result, state => {
  if (state === "passed") {
    clearSetup();
    message.value = "";
  }
  if (state === "passed" || state === "invalid" || state === "timeout") {
    try { sessionStorage.removeItem(storageKey); } catch {}
  }
});
onBeforeUnmount(() => { disposed = true; clearSetup(); });

async function prepare() {
  const response = await syncApiRequest<{ token: string; expiresAt: string }>(
    "POST", `/sync/observations/devices/${encodeURIComponent(props.device.id)}/iphone`,
    { bindingVersion: props.device.bindingVersion, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
  );
  if (disposed || !active.value) throw new Error("设备状态已改变，请重新打开设备卡片。");
  const text = configurationText(location.origin, response.token);
  setup.value = { text, activated: false, expiresAt: response.expiresAt };
  return text;
}

async function openConfig(forceRotate = false) {
  if (locked.value) return;
  error.value = "";
  message.value = "";
  if (location.protocol !== "https:") {
    error.value = "请在 iPhone 的 Safari 中打开家庭站点的 HTTPS 地址再获取配置。";
    return;
  }
  if (!forceRotate && setup.value) {
    clearSetup();
    return;
  }
  loadingConfig.value = true;
  try {
    if (forceRotate) {
      await prepare();
      showConfig.value = false;
      message.value = "已生成新的 iPhone 安装配置，默认隐藏，可直接复制或展开查看。";
      return;
    }
    const existing = await syncApiRequest<{ token: string | null; activated: boolean; expiresAt: string | null }>(
      "GET", `/sync/observations/devices/${encodeURIComponent(props.device.id)}/iphone`,
    );
    if (disposed || !active.value) return;
    if (existing.token) {
      setup.value = {
        text: configurationText(location.origin, existing.token),
        activated: existing.activated,
        expiresAt: existing.expiresAt,
      };
    } else {
      await prepare();
    }
    showConfig.value = false;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "未能获取安装配置，请重试。";
  } finally {
    loadingConfig.value = false;
  }
}

async function copySetup() {
  if (!setup.value) return;
  error.value = "";
  try {
    await navigator.clipboard.writeText(setup.value.text);
    message.value = "iPhone 安装配置已复制，请粘贴到快捷指令导入或第 1 步文本中。";
  } catch {
    showConfig.value = true;
    error.value = "自动复制未成功，请点击下方文本框手动全选复制。";
  }
}

async function install() {
  if (locked.value) return;
  error.value = "";
  message.value = "";
  if (location.protocol !== "https:") {
    error.value = "请在 iPhone 的 Safari 中打开家庭站点的 HTTPS 地址再安装。本机预览地址无法供手机上报。";
    return;
  }
  installing.value = true;
  try {
    const text = setup.value ? Promise.resolve(setup.value.text) : prepare();
    const copying = typeof navigator.clipboard?.write === "function" && typeof ClipboardItem !== "undefined"
      ? navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then(value => new Blob([value], { type: "text/plain" })) })])
      : text.then(value => navigator.clipboard.writeText(value));
    const [, copied] = await Promise.allSettled([text, copying]);
    if (disposed || !active.value) return;
    await text;
    if (copied.status === "rejected") {
      showConfig.value = true;
      error.value = "自动复制未成功。请手动复制下方配置，然后打开安装包。";
      return;
    }
    showConfig.value = false;
    message.value = "配置已复制。在系统设置问题中粘贴一次，保留名称 BabyTime。";
    location.assign(shortcutAsset);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "未能获取配置，请重试。";
  } finally {
    installing.value = false;
  }
}

function startTest() {
  if (locked.value || !props.connected || !props.live) {
    error.value = "请先恢复家庭服务器连接。";
    emit("refresh");
    return;
  }
  error.value = "";
  const test = { id: nextTestId.value, deviceId: props.device.id, bindingVersion: props.device.bindingVersion, startedAt: serverNow.value };
  probe.value = test;
  try { sessionStorage.setItem(storageKey, JSON.stringify(test)); } catch {}
  nextTestId.value = `test-${createId()}`;
  if (isIOS) location.assign(shortcutTestLink(test.id));
}
</script>

<template>
  <section class="connection" :aria-label="`${device.name} 接收状态`">
    <div class="receipt">
      <Radio :size="17" aria-hidden="true" />
      <span v-if="!connected">状态暂时不可用，正在重连</span>
      <span v-else-if="!active">已停止接收</span>
      <span v-else-if="live?.lastReceivedAt">
        最近收到{{ live.lastReceivedKind === "sound" ? "声响" : "心跳" }} · {{ time(live.lastReceivedAt) }}
      </span>
      <span v-else>等候首次上报</span>
    </div>
    <small v-if="live?.lastTestAt">上次测试 · {{ time(live.lastTestAt) }}</small>
    <template v-if="active">
      <div class="controls">
        <button class="button button-primary" type="button" :disabled="locked" @click="install">
          <Smartphone :size="16" aria-hidden="true" />
          {{ installing ? "准备中…" : live?.installed ? "重新安装快捷指令" : "一键安装 iPhone 快捷指令" }}
        </button>
        <button class="button button-secondary" type="button" :disabled="locked" @click="openConfig(false)">
          {{ loadingConfig ? "读取中…" : setup ? "收起配置" : "安装配置" }}
        </button>
        <button class="button button-secondary" type="button" :disabled="locked || !connected" @click="startTest">测试连接</button>
      </div>
      <p v-if="!isIOS" class="hint">请在要上报的 iPhone 上打开本页安装。其他设备可点「测试连接」获取测试参数。</p>
      <p v-if="message" role="status">{{ message }}</p>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <div v-if="setup" class="setup">
        <strong v-if="setup.activated">当前 iPhone 安装配置已激活（默认隐藏）</strong>
        <strong v-else-if="setup.expiresAt">请在 {{ time(setup.expiresAt) }} 前首次运行（默认隐藏）</strong>
        <p>在「下载项」打开 BabyTime.shortcut，粘贴这里的安装配置并添加（不要使用通用设备凭证）。回到这里点「测试连接」，首次使用请允许访问家庭站点。</p>
        <p>配置仅供这台设备使用，含上报凭证。不要转发配置或已配置的指令。</p>
        <label v-if="showConfig">iPhone 安装配置
          <textarea :value="setup.text" rows="3" readonly spellcheck="false" @focus="($event.target as HTMLTextAreaElement).select()" />
        </label>
        <p v-else class="masked">配置已隐藏：<code>{"url":"…","authorization":"Bearer ••••••••"}</code></p>
        <div class="controls">
          <button class="button button-secondary" type="button" @click="copySetup">复制配置</button>
          <button class="button button-ghost" type="button" @click="showConfig = !showConfig">{{ showConfig ? "隐藏配置" : "显示配置" }}</button>
          <button class="button button-ghost" type="button" :disabled="locked" @click="openConfig(true)">重新生成</button>
          <a :href="shortcutAsset" class="button button-ghost">打开安装包</a>
          <button class="button button-ghost" type="button" @click="clearSetup(); message = ''; error = ''">关闭</button>
        </div>
      </div>
      <div v-if="probe" class="probe" role="status">
        <strong v-if="result === 'passed'"><CheckCircle2 :size="16" aria-hidden="true" /> 测试成功，已收到本次回执</strong>
        <span v-else-if="result === 'timeout'">60 秒内没有收到匹配的回执。请检查指令名称、网络权限和设备绑定，再试一次。</span>
        <span v-else-if="result === 'offline'">回到本页并联网后会自动核对回执。</span>
        <span v-else-if="result === 'invalid'">设备绑定已变化，请刷新后重试。</span>
        <template v-else>
          <strong>等待设备回执 · {{ seconds }} 秒</strong>
          <p v-if="isIOS">请允许打开「快捷指令」，运行完成后回到本页。</p>
          <p v-else>请从配对设备上报一条 <code>kind: test</code>，使用当前发生时间，事件编号填入 <code>{{ probe.id }}</code>。</p>
        </template>
      </div>
      <details>
        <summary>如何自动上报婴儿哭声？</summary>
        <ol>
          <li>在 iPhone「设置 → 辅助功能」打开「声音识别」，启用婴儿哭声。</li>
          <li>在「快捷指令 → 自动化」新建声音识别触发，选择婴儿哭声和立即运行。</li>
          <li>添加「文本」动作并填入 <code>cry</code>。再添加「运行快捷指令」，选 BabyTime，输入选上一步的文本。</li>
        </ol>
        <p>手动运行只测试连接。哭声仅生成待核对观察。系统没有定时心跳，不能据此判断设备持续在线。</p>
      </details>
    </template>
  </section>
</template>

<style scoped>
.connection, .setup, .probe { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-width: 0; overflow-wrap: anywhere; }
.connection { font-size: 14px; line-height: 1.6; }
.receipt, .controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.receipt svg { color: var(--accent); }
.receipt span { flex: 1; }
.controls > * { min-height: 44px; white-space: normal; text-align: center; text-decoration: none; }
.controls > [aria-disabled=true] { opacity: .55; }
.setup, .probe { padding: 12px; border-radius: 12px; background: var(--tint); }
.probe strong { display: inline-flex; align-items: center; gap: 6px; }
small, .hint, .masked { color: var(--muted); font-size: 13px; }
p { margin: 0; }
summary { cursor: pointer; min-height: 44px; padding-top: 10px; color: var(--accent); }
textarea { display: block; width: 100%; padding: 8px; color: var(--ink); background: var(--surface); font-size: 16px; border: 1px solid var(--line); border-radius: 10px; }
ol { padding-left: 20px; }
@media(max-width: 480px) { .controls > * { flex: 1 1 auto; } }
</style>
