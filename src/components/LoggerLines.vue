<script setup lang="ts">
import { nextTick, ref, watch } from "vue";

const props = defineProps<{ lines: string[] }>();

const scrollEl = ref<HTMLElement | null>(null);
let stuckToBottom = true;

function nearBottom(el: HTMLElement): boolean {
  return el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
}

function onScroll() {
  const el = scrollEl.value;
  if (el) stuckToBottom = nearBottom(el);
}

watch(
  () => props.lines,
  async () => {
    const el = scrollEl.value;
    if (!el) return;
    const was = stuckToBottom || nearBottom(el);
    await nextTick();
    if (was) el.scrollTop = el.scrollHeight;
  },
  { deep: true },
);
</script>

<template>
  <div ref="scrollEl" class="logger-lines" @scroll="onScroll">
    <div v-if="!lines.length" class="logger-empty">(no lines yet)</div>
    <div v-for="(line, i) in lines" :key="i" class="logger-row">{{ line || " " }}</div>
  </div>
</template>

<style scoped>
.logger-lines {
  box-sizing: border-box;
  height: 100%;
  overflow: auto;
  padding: 4px 8px;
}
.logger-row {
  white-space: pre;
  min-height: 1em;
}
.logger-empty {
  color: #777;
  user-select: none;
}
@media (prefers-color-scheme: dark) {
  .logger-empty {
    color: #999;
  }
}
</style>
