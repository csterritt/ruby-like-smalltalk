<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref } from "vue";
import { emitTo, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { FONT_FAMILY, FONT_SIZE } from "./fonts";
import {
  LOGGER_CLEAR,
  LOGGER_LINES,
  LOGGER_READY,
  type LoggerLines,
} from "./logger";
import LoggerLinesView from "./components/LoggerLines.vue";

const label = new URLSearchParams(location.search).get("logger") ?? "";
const lines = ref<string[]>([]);
const self = getCurrentWebviewWindow();

const menu = ref<{ x: number; y: number } | null>(null);
const menuEl = ref<HTMLElement | null>(null);

async function onContextMenu(e: MouseEvent) {
  menu.value = { x: e.clientX, y: e.clientY };
  await nextTick();
  const el = menuEl.value;
  const m = menu.value;
  if (!el || !m) return;
  const r = el.getBoundingClientRect();
  menu.value = {
    x: Math.max(0, Math.min(m.x, window.innerWidth - r.width)),
    y: Math.max(0, Math.min(m.y, window.innerHeight - r.height)),
  };
}

async function closeWindow() {
  menu.value = null;
  await self.close();
}

async function clearLog() {
  menu.value = null;
  await emitTo("main", LOGGER_CLEAR, { label });
}

function onDocPointerDown(e: PointerEvent) {
  if (menu.value && !menuEl.value?.contains(e.target as Node)) {
    menu.value = null;
  }
}

function onKeyDown(e: KeyboardEvent) {
  if (e.key === "Escape") menu.value = null;
}

let unlistens: UnlistenFn[] = [];

onMounted(async () => {
  const root = document.documentElement;
  root.style.setProperty("--app-font-family", FONT_FAMILY);
  root.style.setProperty("--app-font-size", FONT_SIZE);

  document.addEventListener("pointerdown", onDocPointerDown);
  document.addEventListener("keydown", onKeyDown);

  unlistens.push(
    await self.listen<LoggerLines>(LOGGER_LINES, (e) => {
      lines.value = e.payload.lines;
    }),
  );
  await emitTo("main", LOGGER_READY, { label });
});

onUnmounted(() => {
  document.removeEventListener("pointerdown", onDocPointerDown);
  document.removeEventListener("keydown", onKeyDown);
  unlistens.forEach((u) => u());
});
</script>

<template>
  <div class="logger-root" @contextmenu.prevent="onContextMenu">
    <LoggerLinesView :lines="lines" />
    <div
      v-if="menu"
      ref="menuEl"
      class="ctx-menu"
      :style="{ left: `${menu.x}px`, top: `${menu.y}px` }"
    >
      <div class="menu-item" role="menuitem" @click="closeWindow">Close</div>
      <div class="menu-item" role="menuitem" @click="clearLog">Clear</div>
    </div>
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

.ctx-menu {
  position: fixed;
  z-index: 4;
  padding: 4px;
  background-color: #f6f6f6;
  border: 1px solid #888;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
}

.menu-item {
  padding: 2px 12px;
  white-space: nowrap;
  cursor: pointer;
}

.menu-item:hover {
  background-color: rgba(128, 128, 128, 0.2);
}

@media (prefers-color-scheme: dark) {
  .ctx-menu {
    background-color: #2f2f2f;
    border-color: #777;
  }
}
</style>
