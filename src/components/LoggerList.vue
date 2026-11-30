<script setup lang="ts">
import { lastLine, type LoggerEntry } from "../logger";

defineProps<{ entries: LoggerEntry[] }>();
const emit = defineEmits<{
  open: [string];
  menu: [string, MouseEvent];
}>();

function onDblClick(tag: string) {
  window.getSelection()?.removeAllRanges();
  emit("open", tag);
}
</script>

<template>
  <div class="logger-list">
    <div
      v-for="entry in entries"
      :key="entry.tag"
      class="logger-entry"
      @dblclick="onDblClick(entry.tag)"
      @contextmenu.prevent="emit('menu', entry.tag, $event)"
    >
      <div class="logger-line">{{ entry.tag }}<span class="logger-count"> ({{ entry.lines.length }})</span></div>
      <div class="logger-line">{{ lastLine(entry) || " " }}</div>
    </div>
  </div>
</template>

<style scoped>
.logger-entry + .logger-entry {
  margin-top: 6px;
}
.logger-line {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: pre;
  min-height: 1em;
}
.logger-count {
  color: #777;
}
@media (prefers-color-scheme: dark) {
  .logger-count {
    color: #999;
  }
}
</style>
