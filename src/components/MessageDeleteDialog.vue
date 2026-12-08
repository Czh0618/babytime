<script setup lang="ts">
import { Trash2 } from "@lucide/vue";
import ModalDialog from "./ModalDialog.vue";

defineProps<{ count: number; cloud: boolean; hasUndo: boolean; busy: boolean; error?: string }>();
const emit = defineEmits<{ close: []; confirm: [] }>();
</script>

<template>
  <ModalDialog title="删除所选消息？" subtitle="MESSAGE MANAGEMENT" :busy="busy" @close="emit('close')">
    <div class="message-delete-copy">
      <p>将删除 {{ count }} 条消息，删除后不可恢复。</p>
      <p>不会删除照护记录、原片、长期记忆或提醒规则。</p>
      <p v-if="cloud">这是家庭共享的消息，删除后家人设备下次刷新时也会同步消失。</p>
      <p v-else>只整理这台设备上的助手对话。</p>
      <p v-if="hasUndo">所选消息包含已保存操作，删除后该气泡里的撤销入口也会消失。</p>
    </div>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <div class="message-delete-actions">
      <button class="button button-secondary" type="button" :disabled="busy" @click="emit('close')">取消</button>
      <button class="button button-danger" type="button" :disabled="busy" @click="emit('confirm')">
        <Trash2 :size="17" />{{ busy ? "正在删除…" : "确认删除消息" }}
      </button>
    </div>
  </ModalDialog>
</template>

<style scoped>
.message-delete-copy {
  display: grid;
  gap: 12px;
  margin-block: 20px;
  color: var(--muted);
  font-size: 14px;
  line-height: 1.8;
}
.message-delete-copy p {
  margin: 0;
  overflow-wrap: anywhere;
}
.message-delete-copy p:first-child {
  color: var(--ink);
  font-weight: 600;
}
.message-delete-actions {
  display: flex;
  justify-content: end;
  gap: 10px;
  flex-wrap: wrap;
}
.message-delete-actions .button {
  flex: 1 1 100px;
}
</style>
