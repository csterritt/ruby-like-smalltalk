<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { FONT_FAMILY, FONT_SIZE } from "./fonts";
import {
  buildHistoryImport,
  defaultHistorySelections,
  HISTORY_IMPORT,
  rowsForHistoryTab,
  type HistoryRow,
  type HistorySelections,
  type HistoryTab,
  type StateHistory,
} from "./historyBrowser";

const tabs: { id: HistoryTab; label: string }[] = [
  { id: "requires", label: "Requires" },
  { id: "functions", label: "Functions" },
  { id: "classes", label: "Classes" },
];

const history = ref<StateHistory | null>(null);
const activeTab = ref<HistoryTab>("requires");
const loading = ref(true);
const error = ref<string | null>(null);
const importing = ref(false);
const selections = reactive<HistorySelections>({
  requires: {},
  functions: {},
  classes: {},
});
const focused = reactive<Record<HistoryTab, string | null>>({
  requires: null,
  functions: null,
  classes: null,
});

onMounted(async () => {
  const root = document.documentElement;
  root.style.setProperty("--app-font-family", FONT_FAMILY);
  root.style.setProperty("--app-font-size", FONT_SIZE);
  try {
    const loaded = await invoke<StateHistory>("load_rls_history");
    history.value = loaded;
    const defaults = defaultHistorySelections(loaded);
    Object.assign(selections.requires, defaults.requires);
    Object.assign(selections.functions, defaults.functions);
    Object.assign(selections.classes, defaults.classes);
    for (const tab of tabs) {
      focused[tab.id] = rowsForHistoryTab(loaded, tab.id)[0]?.key ?? null;
    }
  } catch (e) {
    error.value = String(e);
  } finally {
    loading.value = false;
  }
});

const rows = computed(() =>
  history.value ? rowsForHistoryTab(history.value, activeTab.value) : [],
);

const focusedRow = computed(() => {
  const key = focused[activeTab.value];
  return rows.value.find((row) => row.key === key) ?? rows.value[0] ?? null;
});

const hasAnyHistory = computed(() =>
  history.value
    ? tabs.some((tab) => rowsForHistoryTab(history.value!, tab.id).length > 0)
    : false,
);

function selectRow(row: HistoryRow) {
  focused[activeTab.value] = row.key;
  selections[activeTab.value][row.item] = row.version.version;
}

function isSelected(row: HistoryRow): boolean {
  return selections[activeTab.value][row.item] === row.version.version;
}

function selectTab(tab: HistoryTab) {
  activeTab.value = tab;
}

async function cancel() {
  await getCurrentWindow().close();
}

async function importSelection() {
  if (!history.value || importing.value) return;
  importing.value = true;
  error.value = null;
  try {
    const payload = buildHistoryImport(history.value, selections);
    await emitTo("main", HISTORY_IMPORT, payload);
    await getCurrentWindow().close();
  } catch (e) {
    error.value = String(e);
    importing.value = false;
  }
}
</script>

<template>
  <div class="history-root">
    <div class="tab-bar" role="tablist">
      <button
        v-for="tab in tabs"
        :key="tab.id"
        class="tab-button"
        :class="{ active: activeTab === tab.id }"
        role="tab"
        :aria-selected="activeTab === tab.id"
        @click="selectTab(tab.id)"
      >
        {{ tab.label }}
      </button>
    </div>

    <div v-if="history?.warnings.length" class="warnings">
      <div v-for="(warning, index) in history.warnings" :key="index">{{ warning }}</div>
    </div>
    <div v-if="error" class="error">{{ error }}</div>

    <div class="history-body">
      <div class="version-list">
        <div v-if="loading" class="empty-list">Loading…</div>
        <div v-else-if="rows.length === 0" class="empty-list">(no history)</div>
        <template v-else>
          <label
            v-for="row in rows"
            :key="row.key"
            class="version-row"
            :class="{ focused: focusedRow?.key === row.key }"
            @click="selectRow(row)"
          >
            <span class="item-name" :title="row.item">{{ row.item }}</span>
            <span class="version-number">{{ row.version.version }}</span>
            <input
              class="version-radio"
              type="radio"
              :name="`${activeTab}-${row.item}`"
              :checked="isSelected(row)"
              @change="selectRow(row)"
            />
          </label>
        </template>
      </div>
      <pre class="version-content">{{ focusedRow?.version.code || "(empty)" }}</pre>
    </div>

    <div class="button-pane">
      <button
        class="action-button"
        :disabled="importing || loading || !hasAnyHistory"
        @click="importSelection"
      >
        Import
      </button>
      <button class="action-button" @click="cancel">Cancel</button>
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
.history-root {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.tab-bar {
  flex: none;
  display: flex;
  border-bottom: 1px solid #888;
}
.tab-button {
  border: none;
  border-right: 1px solid #888;
  background: transparent;
  color: inherit;
  font: inherit;
  padding: 5px 14px;
  cursor: pointer;
}
.tab-button.active {
  background: #d8e8ff;
  color: #111;
}
.warnings,
.error {
  flex: none;
  padding: 4px 8px;
  border-bottom: 1px solid #888;
  white-space: pre-wrap;
}
.warnings {
  color: #9a6500;
  background: #fff5d6;
}
.error {
  color: #c0392b;
}
.history-body {
  flex: 1;
  min-height: 0;
  display: flex;
}
.version-list {
  width: 42%;
  min-width: 220px;
  overflow: auto;
  border-right: 1px solid #888;
}
.empty-list {
  padding: 8px;
  opacity: 0.55;
}
.version-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  gap: 8px;
  align-items: center;
  padding: 3px 8px;
  cursor: pointer;
  user-select: none;
}
.version-row.focused {
  background: #e8f0fe;
  color: #111;
}
.item-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
.version-number {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.version-radio {
  margin: 0 0 0 2px;
}
.version-content {
  flex: 1;
  min-width: 0;
  overflow: auto;
  margin: 0;
  padding: 8px;
  font: inherit;
  white-space: pre;
}
.button-pane {
  flex: none;
  display: flex;
  justify-content: space-between;
  border-top: 1px solid #888;
  padding: 0 8px;
}
.action-button {
  border: none;
  background: none;
  color: inherit;
  font: inherit;
  padding: 5px 10px;
  cursor: pointer;
}
.action-button:hover {
  opacity: 0.7;
}
.action-button:disabled {
  opacity: 0.35;
  cursor: default;
}
@media (prefers-color-scheme: dark) {
  .tab-bar,
  .warnings,
  .error,
  .version-list,
  .button-pane {
    border-color: #777;
  }
  .tab-button {
    border-right-color: #777;
  }
  .tab-button.active,
  .version-row.focused {
    background: #334155;
    color: #f6f6f6;
  }
  .warnings {
    color: #ffd166;
    background: #3a3018;
  }
  .error {
    color: #ff7b72;
  }
}
</style>
