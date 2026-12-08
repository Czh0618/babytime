<script setup lang="ts">
import { Archive, ArchiveRestore, ListChecks, Trash2, X } from "@lucide/vue";
import { MAX_MESSAGE_BATCH, type MessageCategory, type MessageOperation, type MessageView } from "../domain/message-management";

defineProps<{
  view: MessageView;
  category: MessageCategory;
  selecting: boolean;
  selectedCount: number;
  selectableCount: number;
  busy: boolean;
  canManage: boolean;
}>();
const emit = defineEmits<{
  view: [value: MessageView];
  category: [value: MessageCategory];
  start: [];
  cancel: [];
  selectLoaded: [];
  clear: [];
  operation: [value: MessageOperation];
}>();
const categories: Array<{ value: MessageCategory; label: string }> = [
  { value: "all", label: "全部" },
  { value: "chat", label: "对话" },
  { value: "reminders", label: "提醒" },
  { value: "reports", label: "报告" },
];

function changeView(event: Event) {
  emit("view", (event.target as HTMLSelectElement).value as MessageView);
}
</script>

<template>
  <div class="message-management">
    <div class="message-management-top">
      <label class="message-view-label">
        <span>消息视图</span>
        <select :value="view" :disabled="busy" @change="changeView">
          <option value="active">当前消息</option>
          <option value="archived">已归档</option>
        </select>
      </label>
      <button v-if="!selecting" class="button button-secondary" type="button" :disabled="busy || !canManage || !selectableCount" @click="emit('start')">
        <ListChecks :size="17" />整理
      </button>
      <button v-else class="button button-ghost" type="button" :disabled="busy" @click="emit('cancel')">
        <X :size="17" />完成
      </button>
    </div>
    <div class="message-categories" role="group" aria-label="消息类别">
      <button
        v-for="item in categories"
        :key="item.value"
        type="button"
        :aria-pressed="category === item.value"
        :disabled="busy"
        @click="emit('category', item.value)"
      >{{ item.label }}</button>
    </div>
    <template v-if="selecting">
      <p class="message-selection-count" role="status">已选 {{ selectedCount }} 条，每次最多 {{ MAX_MESSAGE_BATCH }} 条</p>
      <div class="message-selection-tools">
        <button class="button button-secondary" type="button" :disabled="busy || !canManage || !selectableCount" @click="emit('selectLoaded')">选择已加载消息</button>
        <button class="button button-ghost" type="button" :disabled="busy || !selectedCount" @click="emit('clear')">取消选择</button>
      </div>
      <div class="message-selection-tools">
        <button class="button button-secondary" type="button" :disabled="busy || !canManage || !selectedCount" @click="emit('operation', view === 'active' ? 'archive' : 'restore')">
          <component :is="view === 'active' ? Archive : ArchiveRestore" :size="17" />{{ view === "active" ? "归档所选" : "恢复所选" }}
        </button>
        <button class="button button-secondary message-delete-button" type="button" :disabled="busy || !canManage || !selectedCount" @click="emit('operation', 'delete')">
          <Trash2 :size="17" />删除所选
        </button>
      </div>
      <p class="message-selection-hint">只整理已加载且可选择的消息；待确认草稿请先确认或取消。</p>
    </template>
  </div>
</template>

<style scoped>
.message-management {
  display: grid;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--surface);
  min-width: 0;
}
.message-management-top,
.message-selection-tools {
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.message-view-label {
  display: grid;
  gap: 4px;
  flex: 1 1 120px;
  min-width: 0;
  color: var(--muted);
  font-size: var(--font-xs);
}
.message-view-label select {
  min-height: 44px;
  width: 100%;
  padding: 8px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  color: var(--ink);
  font-size: 16px;
}
.message-categories {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 4px;
}
.message-categories button {
  min-height: 44px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--muted);
  font-size: 13px;
  padding: 8px 4px;
}
.message-categories button[aria-pressed="true"] {
  background: var(--tint);
  color: var(--accent);
  font-weight: 700;
}
.message-selection-count,
.message-selection-hint {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.7;
  overflow-wrap: anywhere;
}
.message-selection-tools .button {
  flex: 1 1 100px;
}
.message-delete-button {
  color: var(--danger);
}
</style>
