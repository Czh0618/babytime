<script setup lang="ts">
import { onMounted, ref } from "vue";
import { BellRing } from "@lucide/vue";
import ModalDialog from "./ModalDialog.vue";
import { disablePush, enablePush, pushAvailable } from "../lib/push";
import { syncApiRequest } from "../lib/sync-service";
import type { BotRule, ProactiveRuleKind } from "../../server/bot/types";
import {
  fetchBotRules,
  fetchBotStatus,
  runProactiveNowApi,
  saveBotRulesApi,
  type BotRuleDefinition,
} from "../lib/bot-service";

const props = defineProps<{
  babyId: string;
}>();
const emit = defineEmits<{ close: []; updated: [] }>();

const rules = ref<BotRule[]>([]);
const definitions = ref<BotRuleDefinition[]>([]);
const quietStart = ref("22:00");
const quietEnd = ref("07:00");
const loading = ref(false);
const loadFailed = ref(false);
const busy = ref(false);
const error = ref("");
const info = ref("");
const pushKey = ref<string | null>(null);
const subscribed = ref(false);
const supported = pushAvailable();

async function togglePush() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  info.value = "";
  try {
    if (subscribed.value) {
      await disablePush(endpoint => syncApiRequest("POST", "/sync/bot/push/unsubscribe", { endpoint }));
      subscribed.value = false;
      info.value = "这台设备的系统通知已关闭。";
    } else if (pushKey.value) {
      await enablePush(pushKey.value, subscription => syncApiRequest("POST", "/sync/bot/push/subscribe", subscription));
      subscribed.value = true;
      info.value = "这台设备已订阅家庭提醒。";
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "系统通知设置失败。";
    if (subscribed.value) {
      const registration = await navigator.serviceWorker.getRegistration("/").catch(() => undefined);
      subscribed.value = Boolean(await registration?.pushManager.getSubscription().catch(() => null));
    }
  } finally {
    busy.value = false;
  }
}

function definitionOf(kind: ProactiveRuleKind) {
  return definitions.value.find((d) => d.ruleKind === kind);
}

function buildRulesPayload() {
  return rules.value.map((rule) => {
    const defaults = definitionOf(rule.ruleKind)?.defaultConfig ?? {};
    const config = {
      ...rule.config,
      quietStart: quietStart.value,
      quietEnd: quietEnd.value,
    };
    if (defaults.hour !== undefined && (typeof config.hour !== "number" || !Number.isFinite(config.hour))) {
      config.hour = defaults.hour;
    }
    if (
      defaults.thresholdMinutes !== undefined &&
      (typeof config.thresholdMinutes !== "number" || !Number.isFinite(config.thresholdMinutes))
    ) {
      config.thresholdMinutes = defaults.thresholdMinutes;
    }
    if (
      defaults.offsetMinutes !== undefined &&
      (typeof config.offsetMinutes !== "number" || !Number.isFinite(config.offsetMinutes))
    ) {
      config.offsetMinutes = defaults.offsetMinutes;
    }
    if (
      defaults.delayMinutes !== undefined &&
      (typeof config.delayMinutes !== "number" || !Number.isFinite(config.delayMinutes))
    ) {
      config.delayMinutes = defaults.delayMinutes;
    }
    return {
      ruleKind: rule.ruleKind,
      enabled: rule.enabled,
      config,
    };
  });
}

async function load() {
  loading.value = true;
  loadFailed.value = false;
  error.value = "";
  try {
    const res = await fetchBotRules(props.babyId);
    rules.value = res.rules;
    definitions.value = res.definitions;
    const first = res.rules[0];
    if (first?.config.quietStart) quietStart.value = first.config.quietStart;
    if (first?.config.quietEnd) quietEnd.value = first.config.quietEnd;
  } catch (err) {
    loadFailed.value = true;
    error.value = err instanceof Error ? err.message : "加载提醒规则失败。";
  } finally {
    loading.value = false;
  }
}

async function save() {
  if (busy.value || loadFailed.value) return;
  busy.value = true;
  error.value = "";
  info.value = "";
  try {
    const res = await saveBotRulesApi(props.babyId, buildRulesPayload());
    rules.value = res.rules;
    info.value = "提醒设置已保存。";
    emit("updated");
  } catch (err) {
    error.value = err instanceof Error ? err.message : "保存提醒设置失败。";
  } finally {
    busy.value = false;
  }
}

async function runNow() {
  if (busy.value || loadFailed.value) return;
  busy.value = true;
  error.value = "";
  info.value = "";
  try {
    const saved = await saveBotRulesApi(props.babyId, buildRulesPayload());
    rules.value = saved.rules;
    const res = await runProactiveNowApi(props.babyId);
    info.value = res.created.length
      ? `已生成 ${res.created.length} 条新提醒，可在助手对话里查看。`
      : "当前没有需要新发出的提醒（今天的可能已经推过了）。";
    emit("updated");
  } catch (err) {
    error.value = err instanceof Error ? err.message : "巡检失败。";
  } finally {
    busy.value = false;
  }
}

onMounted(async () => {
  void load();
  if (!supported) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration("/");
    subscribed.value = Boolean(await registration?.pushManager.getSubscription());
    pushKey.value = (await fetchBotStatus()).pushPublicKey ?? null;
  } catch {
    pushKey.value = null;
  }
});
</script>

<template>
  <ModalDialog
    title="主动提醒设置"
    subtitle="PROACTIVE AGENT"
    :busy="busy"
    @close="emit('close')"
  >
    <p class="modal-lead">
      同步服务会在后台定期检查这些规则，并把日报或到期提醒发到助手对话流。相同日期/事件不会重复提醒。
    </p>
    <p v-if="loading" class="rules-empty">正在读取设置…</p>
    <div v-else-if="loadFailed" class="rules-actions">
      <p class="form-error" role="alert">{{ error }}</p>
      <button class="button button-secondary" type="button" @click="load">重试加载</button>
    </div>
    <template v-else>
      <div class="rule-card push-setting">
        <strong>本机系统通知</strong>
        <small v-if="!supported">当前浏览器不支持系统通知，仍可在助手查看。</small>
        <small v-else-if="!pushKey && !subscribed">家庭服务器暂未启用推送，提醒会保存在助手里。</small>
        <template v-else>
          <small>接收全家的提醒。锁屏只显示通用提示，点开后查看待处理事项。</small>
          <button class="button button-secondary" type="button" :disabled="busy" @click="togglePush">
            {{ subscribed ? "关闭本机通知" : "开启本机通知" }}
          </button>
        </template>
      </div>
      <div class="quiet-row">
        <label>
          <span>夜间免打扰开始</span>
          <input v-model="quietStart" type="time" />
        </label>
        <label>
          <span>夜间免打扰结束</span>
          <input v-model="quietEnd" type="time" />
        </label>
      </div>
      <ul class="rules-list">
        <li v-for="rule in rules" :key="rule.ruleKind" class="rule-card">
          <label class="rule-toggle">
            <input v-model="rule.enabled" type="checkbox" />
            <span>
              <strong>{{ definitionOf(rule.ruleKind)?.label ?? rule.ruleKind }}</strong>
              <small>{{ definitionOf(rule.ruleKind)?.description }}</small>
            </span>
          </label>
          <div v-if="rule.enabled" class="rule-params">
            <label v-if="rule.config.hour !== undefined">
              <span>触发时刻（小时）</span>
              <input v-model.number="rule.config.hour" type="number" min="0" max="23" />
            </label>
            <label v-if="rule.config.thresholdMinutes !== undefined">
              <span>超时阈值（分钟）</span>
              <input v-model.number="rule.config.thresholdMinutes" type="number" min="30" max="720" />
            </label>
            <label v-if="rule.config.offsetMinutes !== undefined">
              <span>参考延后（分钟）</span>
              <input v-model.number="rule.config.offsetMinutes" type="number" min="5" max="240" />
            </label>
            <label v-if="rule.config.delayMinutes !== undefined">
              <span>延迟入待办（分钟）</span>
              <input v-model.number="rule.config.delayMinutes" type="number" min="5" max="240" />
            </label>
          </div>
        </li>
      </ul>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <p v-if="info" class="rules-info" role="status">{{ info }}</p>
      <div class="rules-actions">
        <button class="button button-primary" type="button" :disabled="busy" @click="save">
          保存设置
        </button>
        <button class="button button-secondary" type="button" :disabled="busy" @click="runNow">
          <BellRing :size="15" />立即检查提醒
        </button>
      </div>
    </template>
  </ModalDialog>
</template>

<style scoped>
.push-setting {
  display: grid;
  gap: 8px;
  margin-bottom: 12px;
}
.quiet-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-bottom: 12px;
}
.quiet-row label,
.rule-params label {
  display: grid;
  gap: 4px;
  font-size: var(--font-xs);
  color: var(--muted);
}
.quiet-row input,
.rule-params input {
  min-height: 44px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  color: inherit;
  font-size: 14px;
}
.rules-list {
  display: grid;
  gap: 8px;
  margin: 0 0 12px;
  padding: 0;
  list-style: none;
}
.rule-card {
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--tint);
}
.rule-toggle {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  cursor: pointer;
}
.rule-toggle input {
  margin-top: 4px;
  width: 18px;
  height: 18px;
  flex: none;
}
.rule-toggle span {
  display: grid;
  gap: 2px;
}
.rule-toggle strong {
  font-size: 14px;
}
.rule-toggle small {
  color: var(--muted);
  font-size: var(--font-xs);
}
.rule-params {
  margin-top: 8px;
  padding-left: 28px;
  max-width: 180px;
}
.rules-info {
  margin: 0 0 10px;
  color: var(--accent);
  font-size: 13px;
}
.rules-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.rules-actions .button {
  min-height: 44px;
}
.rules-empty {
  color: var(--muted);
  font-size: 13px;
}
</style>
