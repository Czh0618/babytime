<script setup lang="ts">
import { Mic } from "@lucide/vue";
defineEmits<{ start: [] }>();
</script>
<template>
  <section class="voice-entry-card">
    <span>说一句，记下今天</span>
    <button class="button button-primary" type="button" aria-label="开始语音记录" @click="$emit('start')">
      <Mic :size="20" aria-hidden="true" />语音记一下
    </button>
  </section>
</template>
<style scoped>
.voice-entry-card { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 12px; border-radius: var(--radius); background: var(--tint); font-size: 13px; }
.voice-entry-card button { flex: none; padding: 8px 12px; min-height: 44px; }
</style>
