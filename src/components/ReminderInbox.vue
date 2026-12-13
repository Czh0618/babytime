<script setup lang="ts">
import { onMounted, ref } from "vue";
import type { BotMessage } from "../../server/bot/types";
import type { BabyProfile } from "../types";
import { localDateTime } from "../domain/date";
import { pendingReminders, resolveReminder } from "../lib/bot-service";
import ModalDialog from "./ModalDialog.vue";

const props = defineProps<{ profiles: BabyProfile[]; enabled: boolean }>();
defineEmits<{ close: [] }>();
const reminders = ref<BotMessage[]>([]);
const busy = ref(false);
const error = ref("");

async function refresh(item?: BotMessage) {
  if (busy.value || !props.enabled) return;
  busy.value = true;
  error.value = "";
  try {
    if (item) await resolveReminder(item.babyId, item.id);
    reminders.value = (await pendingReminders()).messages;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "请稍后再试。";
  } finally {
    busy.value = false;
  }
}

onMounted(() => refresh());
</script>

<template>
  <ModalDialog title="家庭待处理提醒" @close="$emit('close')">
    <p v-if="!enabled">这台设备尚未开启同步，请在「我的」中检查设置。</p>
    <template v-else>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <p v-else-if="busy" role="status">正在同步家庭提醒…</p>
      <p v-else-if="!reminders.length">当前没有待处理的提醒。</p>
      <p v-else class="muted">最近 30 条待办。标为已处理后，家人也会看到处理结果。</p>
      <button type="button" class="button button-ghost" :disabled="busy" @click="refresh()">刷新</button>
      <article v-for="item in reminders" :key="item.id">
        <strong>{{ profiles.find(profile => profile.id === item.babyId)?.name || "宝宝" }}</strong>
        <small>{{ localDateTime(new Date(item.createdMs)).replace("T", " ") }}</small>
        <p>{{ item.content }}</p>
        <button type="button" class="button button-secondary" :disabled="busy" @click="refresh(item)">标为已处理</button>
      </article>
    </template>
  </ModalDialog>
</template>

<style scoped>
article { border-top: 1px solid var(--line); padding: 16px 0; overflow-wrap: anywhere; }
small { display: block; color: var(--muted); }
p { white-space: pre-line; }
</style>
