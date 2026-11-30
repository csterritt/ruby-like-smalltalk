<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import { emitTo, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { FONT_FAMILY, FONT_SIZE } from "./fonts";
import { LOGGER_LINES, LOGGER_READY, type LoggerLines } from "./logger";
import LoggerLinesView from "./components/LoggerLines.vue";

const label = new URLSearchParams(location.search).get("logger") ?? "";
const lines = ref<string[]>([]);

let unlistens: UnlistenFn[] = [];

onMounted(async () => {
  const root = document.documentElement;
  root.style.setProperty("--app-font-family", FONT_FAMILY);
  root.style.setProperty("--app-font-size", FONT_SIZE);

  const self = getCurrentWebviewWindow();
  unlistens.push(
    await self.listen<LoggerLines>(LOGGER_LINES, (e) => {
      lines.value = e.payload.lines;
    }),
  );
  await emitTo("main", LOGGER_READY, { label });
});

onUnmounted(() => {
  unlistens.forEach((u) => u());
});
</script>

<template>
  <div class="logger-root">
    <LoggerLinesView :lines="lines" />
  </div>
</template>

<style>
html,
body,
#app {
  margin: 0;
  height: 100%;
  overflow: hidden;
}

body {
  font-family: var(--app-font-family, "Maple Mono NF"), monospace;
  font-size: var(--app-font-size, 14pt);
  color: #0f0f0f;
  background-color: #f6f6f6;
}

@media (prefers-color-scheme: dark) {
  body {
    color: #f6f6f6;
    background-color: #2f2f2f;
  }
}
</style>

<style scoped>
.logger-root {
  height: 100%;
}
</style>
