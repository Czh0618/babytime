<script setup lang="ts">
import { onMounted, ref } from "vue";
import { Pencil, Plus, Trash2 } from "@lucide/vue";
import ModalDialog from "./ModalDialog.vue";
import type { BotMemory, MemoryCategory, MemoryScope } from "../../server/bot/types";
import {
  createBotMemoryApi,
  deleteBotMemoryApi,
  fetchBotMemories,
  updateBotMemoryApi,
} from "../lib/bot-service";

const props = defineProps<{
  babyId: string;
  babyName?: string;
}>();
const emit = defineEmits<{ close: [] }>();

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  preference: "照护偏好",
  allergy_food: "辅食与过敏",
  routine: "作息习惯",
  family: "家庭分工",
};

const memories = ref<BotMemory[]>([]);
const loading = ref(false);
const busy = ref(false);
const error = ref("");
const newCategory = ref<MemoryCategory>("preference");
const newScope = ref<MemoryScope>("baby");
const newContent = ref("");
const editingId = ref<string | null>(null);
const editingCategory = ref<MemoryCategory>("preference");
const editingContent = ref("");

async function load(showSpinner = true) {
  if (showSpinner) loading.value = true;
  error.value = "";
  try {
    const res = await fetchBotMemories(props.babyId);
    memories.value = res.memories;
  } catch (err) {
    error.value = err instanceof Error ? err.message : "加载记忆失败。";
  } finally {
    if (showSpinner) loading.value = false;
  }
}

async function addMemory() {
  const content = newContent.value.trim();
  if (!content || busy.value || loading.value) return;
  busy.value = true;
  error.value = "";
  try {
    await createBotMemoryApi({
      babyId: props.babyId,
      category: newCategory.value,
      scope: newCategory.value === "family" ? "family" : newScope.value,
      content,
    });
    newContent.value = "";
    await load(false);
  } catch (err) {
    error.value = err instanceof Error ? err.message : "保存记忆失败。";
  } finally {
    busy.value = false;
  }
}

function startEdit(item: BotMemory) {
  editingId.value = item.id;
  editingCategory.value = item.category;
  editingContent.value = item.content;
}

async function saveEdit() {
  if (!editingId.value || !editingContent.value.trim() || busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await updateBotMemoryApi(editingId.value, {
      category: editingCategory.value,
      content: editingContent.value.trim(),
    });
    editingId.value = null;
    await load(false);
  } catch (err) {
    error.value = err instanceof Error ? err.message : "更新记忆失败。";
  } finally {
    busy.value = false;
  }
}

async function removeMemory(id: string) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await deleteBotMemoryApi(id);
    memories.value = memories.value.filter((item) => item.id !== id);
  } catch (err) {
    error.value = err instanceof Error ? err.message : "删除记忆失败。";
  } finally {
    busy.value = false;
  }
}

onMounted(() => void load());
</script>

<template>
  <ModalDialog
    title="助手记忆"
    subtitle="PERSONAL MEMORY"
    :busy="busy"
    @close="emit('close')"
  >
    <p class="modal-lead">
      助手会记住{{ babyName || "宝宝" }}的喂养偏好、辅食反应、作息和家庭分工，下次对话时自动参考。所有记忆都透明可控，随时修改或删除。
    </p>
    <form class="memory-add" @submit.prevent="addMemory">
      <div class="memory-row">
        <select v-model="newCategory" aria-label="记忆分类">
          <option v-for="(label, key) in CATEGORY_LABELS" :key="key" :value="key">
            {{ label }}
          </option>
        </select>
        <select v-if="newCategory !== 'family'" v-model="newScope" aria-label="适用范围">
          <option value="baby">仅当前宝宝</option>
          <option value="family">全家人共用</option>
        </select>
      </div>
      <div class="memory-input-line">
        <input
          v-model="newContent"
          maxlength="160"
          placeholder="例如：常喝爱他美一段，一般每次 120 ml"
          aria-label="新增记忆内容"
        />
        <button class="button button-primary small" type="submit" :disabled="!newContent.trim() || busy">
          <Plus :size="15" />记住
        </button>
      </div>
    </form>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-if="loading" class="memory-empty">正在读取记忆…</p>
    <p v-else-if="!memories.length" class="memory-empty">
      还没有长期记忆。你可以在上面添加，或在对话里说「记住：晚上由爸爸负责换尿布」。
    </p>
    <ul v-else class="memory-list">
      <li v-for="item in memories" :key="item.id" class="memory-item">
        <template v-if="editingId === item.id">
          <div class="memory-edit-box">
            <select v-model="editingCategory" aria-label="修改分类">
              <option v-for="(label, key) in CATEGORY_LABELS" :key="key" :value="key">
                {{ label }}
              </option>
            </select>
            <input v-model="editingContent" maxlength="160" aria-label="修改记忆内容" />
            <div class="memory-item-actions">
              <button class="button button-primary small" type="button" :disabled="!editingContent.trim() || busy" @click="saveEdit">保存</button>
              <button class="button button-secondary small" type="button" :disabled="busy" @click="editingId = null">取消</button>
            </div>
          </div>
        </template>
        <template v-else>
          <div class="memory-body">
            <span class="memory-badge">{{ CATEGORY_LABELS[item.category] }} · {{ item.scope === 'family' ? '全家' : '宝宝' }}</span>
            <p>{{ item.content }}</p>
          </div>
          <div class="memory-item-actions">
            <button class="icon-button" type="button" aria-label="编辑记忆" :disabled="busy" @click="startEdit(item)">
              <Pencil :size="15" />
            </button>
            <button class="icon-button" type="button" aria-label="删除记忆" :disabled="busy" @click="removeMemory(item.id)">
              <Trash2 :size="15" />
            </button>
          </div>
        </template>
      </li>
    </ul>
  </ModalDialog>
</template>

<style scoped>
.memory-add {
  display: grid;
  gap: 8px;
  margin-bottom: 12px;
}
.memory-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.memory-row select,
.memory-edit-box select {
  min-height: 44px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  color: inherit;
  font: inherit;
}
.memory-input-line {
  display: flex;
  gap: 8px;
}
.memory-input-line input,
.memory-edit-box input {
  flex: 1;
  min-width: 0;
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  color: inherit;
  font-size: 14px;
}
.memory-empty {
  color: var(--muted);
  font-size: 13px;
}
.memory-list {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.memory-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--tint);
}
.memory-body {
  min-width: 0;
  flex: 1;
}
.memory-badge {
  display: inline-block;
  margin-bottom: 4px;
  color: var(--muted);
  font-size: var(--font-xs);
}
.memory-body p {
  margin: 0;
  font-size: 14px;
  overflow-wrap: anywhere;
}
.memory-item-actions {
  display: flex;
  gap: 4px;
  flex: none;
}
.memory-edit-box {
  display: grid;
  gap: 8px;
  width: 100%;
}
</style>
