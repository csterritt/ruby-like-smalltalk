<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { layoutColumns } from "./columns";
import {
  compareEntries,
  displayName,
  flattenTree,
  formatMtime,
  formatSize,
  sortTree,
  type DirEntry,
  type DirMode,
  type DirRow,
  type TreeRoot,
} from "./dirlist";
import {
  lineNumberLabel,
  lineNumberWidth,
  realLineCount,
  type FileScanView,
} from "./fileScan";
import {
  initialState,
  isPaged,
  layout,
  normalize,
  page,
  reveal,
  runLines,
  scroll,
  setSplit,
  toBottom,
  toTop,
  type Geom,
  type PagerState,
  type Region,
} from "./pager";
import FileName from "./components/FileName.vue";
import GearIcon from "./components/GearIcon.vue";
import RubyConsole from "./components/RubyConsole.vue";
import VarList from "./components/VarList.vue";
import CodeList from "./components/CodeList.vue";
import LoggerLinesView from "./components/LoggerLines.vue";
import { emptyPanes, type PaneEntry, type Panes } from "./snapshot";
import { FONT_FAMILY, FONT_SIZE } from "./fonts";
import {
  EDITOR_INIT,
  EDITOR_READY,
  EDITOR_RESULT,
  EDITOR_SAVE,
  editorText,
  type EditorReady,
  type EditorSave,
} from "./editor";
import {
  LOGGER_CLEAR,
  LOGGER_LINES,
  LOGGER_READY,
  LoggerModel,
  type LoggerReady,
} from "./logger";
import {
  HISTORY_IMPORT,
  historyImportSteps,
  type HistoryImportPayload,
} from "./historyBrowser";
import type { RubyEvent, SubmitResult } from "./console";

const panes = ref<Panes>(emptyPanes());
type CtxMenu =
  | { kind: "pane"; x: number; y: number; area: keyof Panes; entry: PaneEntry }
  | { kind: "logger"; x: number; y: number; tag: string };
const ctxMenu = ref<CtxMenu | null>(null);
const ctxMenuEl = ref<HTMLElement | null>(null);

async function clampCtxMenu() {
  await nextTick();
  const el = ctxMenuEl.value;
  const m = ctxMenu.value;
  if (!el || !m) return;
  const r = el.getBoundingClientRect();
  ctxMenu.value = {
    ...m,
    x: Math.max(0, Math.min(m.x, window.innerWidth - r.width)),
    y: Math.max(0, Math.min(m.y, window.innerHeight - r.height)),
  };
}

function openCtxMenu(area: keyof Panes, entry: PaneEntry, e: MouseEvent) {
  ctxMenu.value = { kind: "pane", x: e.clientX, y: e.clientY, area, entry };
  void clampCtxMenu();
}

function openLoggerCtxMenu(tag: string, e: MouseEvent) {
  ctxMenu.value = { kind: "logger", x: e.clientX, y: e.clientY, tag };
  void clampCtxMenu();
}

function closeCtxMenu() {
  ctxMenu.value = null;
}

function removeCtxEntry() {
  const m = ctxMenu.value;
  if (!m || m.kind !== "pane") return;
  ctxMenu.value = null;
  void consoleRef.value?.remove(m.area, m.entry);
  consoleRef.value?.focus();
}

function openLoggerCtx() {
  const m = ctxMenu.value;
  if (!m || m.kind !== "logger") return;
  ctxMenu.value = null;
  void openLogger(m.tag);
}

function clearLoggerCtx() {
  const m = ctxMenu.value;
  if (!m || m.kind !== "logger") return;
  ctxMenu.value = null;
  loggers.clear(m.tag);
  pushLoggerLines(m.tag);
}

function removeLoggerCtx() {
  const m = ctxMenu.value;
  if (!m || m.kind !== "logger") return;
  ctxMenu.value = null;
  removeLogger(m.tag);
}

interface EditorDef {
  area?: keyof Panes;
  name: string;
  code: string;
  mode: "define" | "prompt";
}

const editors = new Map<string, WebviewWindow>();
const editorDefs = new Map<string, EditorDef>();
let editorSeq = 0;

function openEditor(def: EditorDef, title: string, key?: string) {
  const label = `editor-${++editorSeq}`;
  editorDefs.set(label, def);
  const w = new WebviewWindow(label, {
    url: "index.html?editor=" + encodeURIComponent(label),
    title,
    width: 640,
    height: 420,
  });
  if (key) editors.set(key, w);
  void w.once("tauri://destroyed", () => {
    if (key) editors.delete(key);
    editorDefs.delete(label);
  });
}

function editCtxEntry() {
  const m = ctxMenu.value;
  if (!m || m.kind !== "pane") return;
  ctxMenu.value = null;
  const key = `${m.area}:${m.entry.name}`;
  const existing = editors.get(key);
  if (existing) {
    void existing.setFocus();
    return;
  }
  openEditor(
    {
      area: m.area,
      name: m.entry.name,
      code: editorText(m.area, m.entry),
      mode: "define",
    },
    `Edit ${m.entry.name}`,
    key,
  );
}

const loggers = reactive(new LoggerModel());
const loggerWins = new Map<string, { label: string; win: WebviewWindow }>();
const loggerTags = new Map<string, string>();
const loggerPending = new Set<string>();
let loggerSeq = 0;

// Coalesce LOGGER_LINES emits to at most one per animation frame per tag,
// so a log storm can't flood IPC.
function pushLoggerLines(tag: string) {
  if (!loggerWins.has(tag) || loggerPending.has(tag)) return;
  loggerPending.add(tag);
  requestAnimationFrame(() => {
    loggerPending.delete(tag);
    const w = loggerWins.get(tag);
    if (!w) return;
    const entry = loggers.get(tag);
    void emitTo(w.label, LOGGER_LINES, {
      tag,
      lines: entry ? [...entry.lines] : [],
    });
  });
}

async function openLogger(tag: string) {
  const existing = loggerWins.get(tag);
  if (existing) {
    await existing.win.unminimize();
    await existing.win.show();
    await existing.win.setFocus();
    return;
  }
  const label = `logger-${++loggerSeq}`;
  const win = new WebviewWindow(label, {
    url: "index.html?logger=" + encodeURIComponent(label),
    title: tag,
    width: 640,
    height: 420,
  });
  const w = { label, win };
  loggerWins.set(tag, w);
  loggerTags.set(label, tag);
  void win.once("tauri://destroyed", () => {
    if (loggerWins.get(tag) === w) loggerWins.delete(tag);
    loggerTags.delete(label);
  });
}

function onLoggerDblClick(tag: string) {
  window.getSelection()?.removeAllRanges();
  void openLogger(tag);
}

function removeLogger(tag: string) {
  loggers.remove(tag);
  const w = loggerWins.get(tag);
  if (w) {
    loggerWins.delete(tag);
    loggerTags.delete(w.label);
    void w.win.close();
  }
}

function onEditLines(text: string) {
  openEditor({ name: "selection", code: text, mode: "prompt" }, "Edit selection");
}

const LINE_WIDTH = 1;

const container = ref<HTMLElement | null>(null);
const leftFraction = ref(0.2);
const rightFraction = ref(0.2);

type Side = "left" | "right";

function startDrag(side: Side, event: PointerEvent) {
  const el = container.value;
  if (!el) return;
  const handle = event.currentTarget as HTMLElement;
  handle.setPointerCapture(event.pointerId);

  const width = el.getBoundingClientRect().width;
  const startX = event.clientX;
  const startLeft = leftFraction.value * width;
  const startRight = rightFraction.value * width;

  const onMove = (e: PointerEvent) => {
    const dx = e.clientX - startX;
    if (side === "left") {
      const max = width - startRight - 2 * LINE_WIDTH;
      leftFraction.value = Math.min(Math.max(startLeft + dx, 0), max) / width;
    } else {
      const max = width - leftFraction.value * width - 2 * LINE_WIDTH;
      rightFraction.value = Math.min(Math.max(startRight - dx, 0), max) / width;
    }
  };
  const onUp = (e: PointerEvent) => {
    handle.releasePointerCapture(e.pointerId);
    handle.removeEventListener("pointermove", onMove);
    handle.removeEventListener("pointerup", onUp);
    handle.removeEventListener("pointercancel", onUp);
    document.body.classList.remove("dragging");
  };

  handle.addEventListener("pointermove", onMove);
  handle.addEventListener("pointerup", onUp);
  handle.addEventListener("pointercancel", onUp);
  document.body.classList.add("dragging");
}

const cwd = ref("");
const dirOpen = ref(false);
const dirError = ref<string | null>(null);
const loading = ref(false);
const measuring = ref(false);
const entries = ref<DirEntry[]>([]);
const treeRoot = ref<TreeRoot>({ items: [] });
const dirMode = ref<DirMode>("columns");
const rows = ref(0);
const colWidths = ref<number[]>([]);
const columnGap = ref(0);

interface MatchSpan {
  col: number;
  len: number;
}

type FileDisplaySeg =
  | {
      kind: "rows";
      region?: Region;
      row: number;
      rows: number;
      lines: {
        index: number;
        text: string;
        numberLabel: string;
        match: MatchSpan | null;
      }[];
    }
  | { kind: "bar" };

interface FileViewState extends FileScanView {
  path: string;
  fileId: number;
  scanError: string | null;
}

interface TextFileStatus {
  scannedLines: number;
  finalLineCount: number | null;
  error: string | null;
}

const fileView = ref<FileViewState | null>(null);
const fileOverlay = ref<HTMLElement | null>(null);
const fileContentEl = ref<HTMLElement | null>(null);
const pager = ref<PagerState>({
  split: 0,
  top: { line: 0, row: 0 },
  bottom: { line: 0, row: 0 },
  bottomAtEnd: true,
});
let pagerFresh = false;
const activeRegion = ref<Region>("top");
const searchQuery = ref("");
const searchRegex = ref(false);
const searchCase = ref(false);
const searchStatus = ref("");
const currentMatch = ref<(MatchSpan & { line: number }) | null>(null);
const paneRows = ref(0);
const fileRowH = ref(0);
const fileBarWidth = ref(0);
const filePaged = ref(false);
const fileSegs = ref<FileDisplaySeg[]>([]);
const lineWrap = ref(false);
const lineDigits = computed(() =>
  fileView.value ? lineNumberWidth(fileView.value) : 1
);
const lineTexts = new Map<number, string>();
const lineHeights = new Map<number, number>();
let fileRowsRequest = 0;
let searchRequest = 0;
let dragSplit: number | null = null;
let wheelLines = 0;
let wheelSteps = 0;
let wheelRegion: Region | null = null;
let fileOpChain: Promise<void> = Promise.resolve();
let fileStatusTimer: ReturnType<typeof setTimeout> | null = null;

function queueFileOp(op: () => Promise<void>) {
  fileOpChain = fileOpChain.then(op).catch((error) => {
    console.error("file op failed:", error);
  });
}

watch(lineDigits, () => {
  lineHeights.clear();
  if (fileView.value) queueFileOp(() => renderFile());
});

function fileGeom(view: FileScanView): Geom {
  return {
    L: realLineCount(view),
    N: paneRows.value,
    height: (line: number) => {
      if (!lineWrap.value) return 1;
      const h = lineHeights.get(line);
      if (h === undefined) throw new Error(`missing height for line ${line}`);
      return h;
    },
  };
}

// Line indices the pager may touch: bounded walks from the start, the
// end, and both region positions.
function fileWindow(view: FileScanView): number[] {
  const L = realLineCount(view);
  const N = paneRows.value;
  const indices: number[] = [];
  const push = (a: number, b: number) => {
    for (let i = Math.max(0, a); i < Math.min(L, b); i++) indices.push(i);
  };
  push(0, N + 2);
  push(L - N - 2, L);
  push(pager.value.top.line - N - 2, pager.value.top.line + 2 * N + 2);
  push(pager.value.bottom.line - N - 2, pager.value.bottom.line + 2 * N + 2);
  return indices;
}

function measureLineHeights(indices: number[]) {
  const overlay = fileOverlay.value;
  const measure = rowMeasure.value;
  if (!overlay || !measure || indices.length === 0) return;
  const cs = getComputedStyle(overlay);
  const width =
    overlay.clientWidth -
    parseFloat(cs.paddingLeft) -
    parseFloat(cs.paddingRight);
  const rowH = measure.getBoundingClientRect().height;
  if (width <= 0 || rowH <= 0) return;

  const host = document.createElement("div");
  host.className = "file-content";
  host.style.position = "absolute";
  host.style.visibility = "hidden";
  host.style.pointerEvents = "none";
  host.style.top = "0";
  host.style.left = "0";
  host.style.width = `${width}px`;
  const digits = lineDigits.value;
  try {
    for (const i of indices) {
      const row = document.createElement("div");
      row.className = "file-line";
      const num = document.createElement("div");
      num.className = "line-num";
      num.style.width = `${digits}ch`;
      num.textContent = String(i + 1);
      const text = document.createElement("div");
      text.className = "file-row line-text";
      text.textContent = lineTexts.get(i) || " ";
      row.appendChild(num);
      row.appendChild(text);
      host.appendChild(row);
    }
    overlay.appendChild(host);
    let k = 0;
    for (const child of Array.from(host.children) as HTMLElement[]) {
      const h = Math.max(1, Math.round(child.getBoundingClientRect().height / rowH));
      lineHeights.set(indices[k++], h);
    }
  } finally {
    host.remove();
  }
}

async function ensureLines(view: FileViewState, indices: number[]) {
  const count = realLineCount(view);
  const want = [...new Set(indices)].filter((i) => i >= 0 && i < count);
  const needText = want.filter((i) => !lineTexts.has(i)).sort((a, b) => a - b);
  if (needText.length > 0) {
    const lines = await invoke<string[]>("read_text_lines", {
      fileId: view.fileId,
      indices: needText,
    });
    if (fileView.value?.fileId !== view.fileId) return;
    needText.forEach((i, k) => lineTexts.set(i, lines[k] ?? ""));
  }
  if (lineWrap.value) {
    measureLineHeights(want.filter((i) => !lineHeights.has(i)));
  }
}

async function renderFile() {
  const view = fileView.value;
  const request = ++fileRowsRequest;
  const count = view ? realLineCount(view) : 0;
  if (!view || view.scanError || count <= 0 || paneRows.value <= 0) {
    fileSegs.value = [];
    filePaged.value = false;
    return;
  }
  try {
    await ensureLines(view, fileWindow(view));
    if (request !== fileRowsRequest || fileView.value?.fileId !== view.fileId) return;
    const g = fileGeom(view);
    const paged = isPaged(g);
    if (paged) {
      pager.value = normalize(g, pagerFresh ? initialState(g) : pager.value);
      pagerFresh = false;
    }
    if (!paged) {
      await ensureLines(view, Array.from({ length: count }, (_, i) => i));
      if (request !== fileRowsRequest || fileView.value?.fileId !== view.fileId) return;
    }
    filePaged.value = paged;
    const match = currentMatch.value;
    fileSegs.value = layout(g, pager.value).map((seg) =>
      seg.kind === "bar"
        ? seg
        : {
            kind: "rows",
            region: seg.region,
            row: seg.row,
            rows: seg.rows,
            lines: runLines(g, seg).map((i) => ({
              index: i,
              text: lineTexts.get(i) ?? "",
              numberLabel: lineNumberLabel(view, i),
              match: match && match.line === i
                ? { col: match.col, len: match.len }
                : null,
            })),
          }
    );
  } catch (error) {
    if (request === fileRowsRequest) {
      console.error("render file failed:", error);
    }
  }
}

function regionHasRows(region: Region): boolean {
  const s = pager.value;
  return region === "top" ? s.split > 0 : paneRows.value - 1 - s.split > 0;
}

function effectiveRegion(): Region {
  const r = activeRegion.value;
  return regionHasRows(r) ? r : r === "top" ? "bottom" : "top";
}

function navigate(step: (g: Geom, s: PagerState) => PagerState) {
  queueFileOp(async () => {
    const view = fileView.value;
    if (!view || realLineCount(view) <= 0 || paneRows.value <= 0) return;
    await ensureLines(view, fileWindow(view));
    if (fileView.value?.fileId !== view.fileId) return;
    const g = fileGeom(view);
    pager.value = step(g, normalize(g, pager.value));
    await renderFile();
  });
}

function toggleLineWrap() {
  menuOpen.value = false;
  queueFileOp(async () => {
    lineWrap.value = !lineWrap.value;
    lineHeights.clear();
    pager.value = {
      ...pager.value,
      top: { line: pager.value.top.line, row: 0 },
      bottom: { line: pager.value.bottom.line, row: 0 },
    };
    await renderFile();
  });
}

function startBarDrag(event: PointerEvent) {
  const content = fileContentEl.value;
  const rowH = fileRowH.value;
  if (!content || rowH <= 0) return;
  const handle = event.currentTarget as HTMLElement;
  handle.setPointerCapture(event.pointerId);
  const contentTop = content.getBoundingClientRect().top;

  const onMove = (e: PointerEvent) => {
    const N = paneRows.value;
    dragSplit = Math.min(
      Math.max(Math.floor((e.clientY - contentTop) / rowH), 0),
      Math.max(0, N - 1),
    );
    queueFileOp(async () => {
      if (dragSplit === null) return;
      const split = dragSplit;
      dragSplit = null;
      const view = fileView.value;
      if (!view || realLineCount(view) <= 0 || paneRows.value <= 0) return;
      await ensureLines(view, fileWindow(view));
      if (fileView.value?.fileId !== view.fileId) return;
      const g = fileGeom(view);
      pager.value = setSplit(g, normalize(g, pager.value), split);
      await renderFile();
    });
  };
  const onUp = (e: PointerEvent) => {
    handle.releasePointerCapture(e.pointerId);
    handle.removeEventListener("pointermove", onMove);
    handle.removeEventListener("pointerup", onUp);
    handle.removeEventListener("pointercancel", onUp);
    document.body.classList.remove("dragging");
  };

  handle.addEventListener("pointermove", onMove);
  handle.addEventListener("pointerup", onUp);
  handle.addEventListener("pointercancel", onUp);
  document.body.classList.add("dragging");
}

watch([searchQuery, searchRegex, searchCase], () => {
  currentMatch.value = null;
  searchStatus.value = "";
});

interface SearchMatch extends MatchSpan {
  line: number;
}

async function runSearch(backward: boolean) {
  const view = fileView.value;
  const query = searchQuery.value;
  if (!view || query === "") return;
  const request = ++searchRequest;
  const prev = currentMatch.value;
  const { line, col } = backward
    ? prev
      ? { line: prev.line, col: prev.col }
      : { line: realLineCount(view), col: 0 }
    : prev
      ? { line: prev.line, col: prev.col + 1 }
      : { line: 0, col: 0 };
  let hit: SearchMatch | null;
  try {
    hit = await invoke<SearchMatch | null>("search_text_file", {
      fileId: view.fileId,
      query,
      line,
      col,
      backward,
      regex: searchRegex.value,
      caseSensitive: searchCase.value,
    });
  } catch (error) {
    if (request === searchRequest && fileView.value?.fileId === view.fileId) {
      searchStatus.value = String(error);
    }
    return;
  }
  if (request !== searchRequest || fileView.value?.fileId !== view.fileId) return;
  if (!hit) {
    searchStatus.value = prev ? "No more matches" : "Not found";
    return;
  }
  const found = hit;
  currentMatch.value = found;
  searchStatus.value = "";
  const region: Region = backward ? "bottom" : "top";
  activeRegion.value = region;
  queueFileOp(async () => {
    const v = fileView.value;
    if (!v || v.fileId !== view.fileId || paneRows.value <= 0) return;
    const N = paneRows.value;
    const lo = Math.max(0, found.line - N - 2);
    const hi = found.line + 2 * N + 2;
    const indices: number[] = [];
    for (let i = lo; i < hi; i++) indices.push(i);
    await ensureLines(v, indices);
    if (fileView.value?.fileId !== v.fileId) return;
    const g = fileGeom(v);
    pager.value = reveal(g, normalize(g, pager.value), region, found.line);
    await renderFile();
  });
}

function onSearchKey(e: KeyboardEvent) {
  if (e.key === "Enter") {
    e.preventDefault();
    void runSearch(e.shiftKey);
  }
}

function scrollTopToStart() {
  activeRegion.value = "top";
  navigate((g, s) => toTop(g, s));
}

function scrollBottomToEnd() {
  activeRegion.value = "bottom";
  navigate((g, s) => toBottom(g, s));
}

function clearFileStatusPoll() {
  if (fileStatusTimer !== null) {
    clearTimeout(fileStatusTimer);
    fileStatusTimer = null;
  }
}

function scheduleFileStatusPoll(fileId: number, delay = 100) {
  clearFileStatusPoll();
  fileStatusTimer = setTimeout(() => {
    fileStatusTimer = null;
    void pollFileStatus(fileId);
  }, delay);
}

async function pollFileStatus(fileId: number) {
  const view = fileView.value;
  if (!view || view.fileId !== fileId) return;
  try {
    const status = await invoke<TextFileStatus>("text_file_status", { fileId });
    const current = fileView.value;
    if (!current || current.fileId !== fileId) return;
    const updated: FileViewState = {
      ...current,
      scannedLines: status.scannedLines,
      lineCount: status.finalLineCount,
      scanError: status.error,
    };
    const changed =
      updated.scannedLines !== current.scannedLines ||
      updated.lineCount !== current.lineCount ||
      updated.scanError !== current.scanError;
    if (changed) {
      fileView.value = updated;
      queueFileOp(() => renderFile());
    }
    if (updated.lineCount === null && updated.scanError === null) {
      scheduleFileStatusPoll(fileId);
    }
  } catch (error) {
    const current = fileView.value;
    if (!current || current.fileId !== fileId) return;
    fileView.value = { ...current, scanError: String(error) };
    queueFileOp(() => renderFile());
  }
}

async function openFile(path: string) {
  const opened = await invoke<{ fileId: number }>("open_text_file", { path });
  clearFileStatusPoll();
  fileRowsRequest++;
  fileSegs.value = [];
  filePaged.value = false;
  fileView.value = {
    path,
    fileId: opened.fileId,
    lineCount: null,
    scannedLines: 0,
    scanError: null,
  };
  pagerFresh = true;
  activeRegion.value = "top";
  searchQuery.value = "";
  searchRegex.value = false;
  searchCase.value = false;
  searchStatus.value = "";
  currentMatch.value = null;
  searchRequest++;
  dragSplit = null;
  wheelLines = 0;
  wheelSteps = 0;
  lineTexts.clear();
  lineHeights.clear();
  closeDir();
  scheduleFileStatusPoll(opened.fileId, 0);
  await nextTick();
  await document.fonts.ready;
  computeFileRows();
}

function computeFileRows() {
  const body = dirBody.value;
  const overlay = fileOverlay.value;
  const measure = rowMeasure.value;
  if (!body || !overlay || !measure) return;
  const cs = getComputedStyle(overlay);
  const avail =
    body.clientHeight -
    parseFloat(cs.paddingTop) -
    parseFloat(cs.paddingBottom) -
    parseFloat(cs.borderTopWidth) -
    parseFloat(cs.borderBottomWidth);
  const rowH = measure.getBoundingClientRect().height;
  fileRowH.value = rowH;
  fileBarWidth.value =
    overlay.clientWidth -
    parseFloat(cs.paddingLeft) -
    parseFloat(cs.paddingRight);
  paneRows.value = rowH > 0 ? Math.floor(avail / rowH) : 0;
  lineHeights.clear();
  if (fileView.value) queueFileOp(() => renderFile());
}

function closeFile() {
  const view = fileView.value;
  clearFileStatusPoll();
  fileRowsRequest++;
  fileSegs.value = [];
  filePaged.value = false;
  fileView.value = null;
  searchRequest++;
  dragSplit = null;
  wheelLines = 0;
  wheelSteps = 0;
  lineTexts.clear();
  lineHeights.clear();
  if (view) {
    void invoke("close_text_file", { fileId: view.fileId }).catch((error) => {
      console.error("close file failed:", error);
    });
  }
}

const middlePane = ref<HTMLElement | null>(null);
const dirBody = ref<HTMLElement | null>(null);
const rowMeasure = ref<HTMLElement | null>(null);
const dirHeader = ref<HTMLElement | null>(null);
const dropdown = ref<HTMLElement | null>(null);
const gridEl = ref<HTMLElement | null>(null);
const gapEl = ref<HTMLElement | null>(null);
const gearButton = ref<HTMLElement | null>(null);
const menuEl = ref<HTMLElement | null>(null);
const menuOpen = ref(false);
const historyAvailable = ref(false);
const consoleRef = ref<{
  ctrlC(): Promise<void>;
  focus(): void;
  restore(e: PaneEntry): Promise<void>;
  remove(area: keyof Panes, e: PaneEntry): Promise<void>;
  notify(tone: "info" | "warn", text: string): void;
  submit(code: string): Promise<SubmitResult>;
  insert(text: string): Promise<SubmitResult>;
} | null>(null);

function restoreEntry(e: PaneEntry) {
  void consoleRef.value?.restore(e);
  consoleRef.value?.focus();
}

let cachedWidths: number[] = [];

function recomputeLayout() {
  const el = dropdown.value;
  if (!el || entries.value.length === 0) {
    rows.value = 0;
    colWidths.value = [];
    return;
  }
  const style = getComputedStyle(el);
  const hPad =
    parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  const available = el.clientWidth - hPad;
  const gap = gapEl.value
    ? Math.ceil(gapEl.value.getBoundingClientRect().width)
    : 0;
  const layout = layoutColumns(
    entries.value.map(displayName),
    cachedWidths,
    available,
    gap
  );
  rows.value = layout.rows;
  colWidths.value = layout.colWidths;
  columnGap.value = gap;
}

async function measureEntries() {
  await document.fonts.ready;
  await nextTick();
  const el = gridEl.value;
  if (!el) {
    measuring.value = false;
    return;
  }
  cachedWidths = Array.from(el.querySelectorAll(".file-name")).map(
    (item) => Math.ceil(item.getBoundingClientRect().width) + 1
  );
  measuring.value = false;
  recomputeLayout();
}

async function showEntries(list: DirEntry[]) {
  list.sort(compareEntries);
  loading.value = false;
  entries.value = list;
  if (list.length === 0 || dirMode.value !== "columns") return;
  measuring.value = true;
  await measureEntries();
}

const listRows = computed<DirRow[]>(() => {
  if (dirMode.value === "tree") {
    return flattenTree(treeRoot.value.items, treeRoot.value.hiddenChildren);
  }
  if (dirMode.value === "long") {
    return entries.value.map((entry) => ({
      kind: "entry" as const,
      entry,
      depth: 0,
    }));
  }
  return [];
});

const listEmpty = computed(() =>
  dirMode.value === "tree"
    ? treeRoot.value.items.length === 0
    : entries.value.length === 0
);

async function fetchDir(path: string) {
  if (dirMode.value === "tree") {
    const root = await invoke<TreeRoot>("list_dir_tree", { path });
    treeRoot.value = { ...root, items: sortTree(root.items) };
    entries.value = [];
    loading.value = false;
  } else {
    treeRoot.value = { items: [] };
    const list = await invoke<DirEntry[]>("list_dir", { path });
    await showEntries(list);
  }
}

async function openDir() {
  closeFile();
  dirOpen.value = true;
  dirError.value = null;
  loading.value = true;
  entries.value = [];
  treeRoot.value = { items: [] };
  try {
    await fetchDir(cwd.value);
  } catch (e) {
    dirError.value = String(e);
  }
  loading.value = false;
}

async function enterDir(path: string) {
  await fetchDir(path);
  cwd.value = path;
  dirError.value = null;
  if (dropdown.value) dropdown.value.scrollTop = 0;
}

function setDirMode(mode: DirMode) {
  dirMode.value = dirMode.value === mode ? "columns" : mode;
  void openDir();
}

function openEntry(entry: DirEntry) {
  return entry.isDir ? enterDir(entry.path) : openFile(entry.path);
}

function closeDir() {
  dirOpen.value = false;
}

function toggleDir() {
  if (dirOpen.value) closeDir();
  else openDir();
}

function toggleMenu() {
  menuOpen.value = !menuOpen.value;
  if (menuOpen.value) void refreshHistoryAvailable();
}

async function chooseDirectory() {
  menuOpen.value = false;
  try {
    const picked = await openDialog({
      directory: true,
      multiple: false,
      defaultPath: cwd.value,
    });
    if (typeof picked === "string") {
      cwd.value = picked;
      closeFile();
      if (dirOpen.value) await openDir();
    }
  } catch (e) {
    console.error("open directory failed:", e);
  }
}

async function restartRuby() {
  menuOpen.value = false;
  try {
    await invoke("ruby_restart");
  } catch (e) {
    consoleRef.value?.notify("warn", `Could not restart Ruby: ${String(e)}`);
  }
}

async function refreshHistoryAvailable() {
  try {
    historyAvailable.value = await invoke<boolean>("rls_history_available");
  } catch {
    historyAvailable.value = false;
  }
}

let historyWindow: { label: string; win: WebviewWindow } | null = null;
let historySeq = 0;

async function browseHistory() {
  menuOpen.value = false;
  await refreshHistoryAvailable();
  if (!historyAvailable.value) {
    consoleRef.value?.notify("warn", "No Ruby history is available.");
    return;
  }
  if (historyWindow) {
    await historyWindow.win.unminimize();
    await historyWindow.win.show();
    await historyWindow.win.setFocus();
    return;
  }
  const label = `history-${++historySeq}`;
  const win = new WebviewWindow(label, {
    url: "index.html?history=1",
    title: "Ruby History",
    width: 900,
    height: 560,
  });
  const current = { label, win };
  historyWindow = current;
  void win.once("tauri://destroyed", () => {
    if (historyWindow === current) historyWindow = null;
  });
}

function browseHistoryFromGear() {
  if (!historyAvailable.value) return;
  void browseHistory();
}

async function importHistory(payload: HistoryImportPayload) {
  const consoleUi = consoleRef.value;
  if (!consoleUi) return;
  const steps = historyImportSteps(payload);
  if (steps.length === 0) {
    consoleUi.notify("info", "The selected history does not contain runnable Ruby source.");
    return;
  }
  let imported = 0;
  for (const step of steps) {
    const result = await consoleUi.submit(step.code);
    if (!result.ok) {
      consoleUi.notify(
        "warn",
        `History import stopped at ${step.label}: ${result.error}`,
      );
      return;
    }
    imported++;
  }
  consoleUi.notify(
    "info",
    `Imported ${imported} ${imported === 1 ? "entry" : "entries"} from Ruby history.`,
  );
}

function onDocPointerDown(e: PointerEvent) {
  const target = e.target as Node;
  if (ctxMenu.value && !ctxMenuEl.value?.contains(target)) {
    closeCtxMenu();
  }
  if (
    menuOpen.value &&
    !menuEl.value?.contains(target) &&
    !gearButton.value?.contains(target)
  ) {
    menuOpen.value = false;
  }
  if (
    fileView.value &&
    !fileOverlay.value?.contains(target) &&
    !dirHeader.value?.contains(target)
  ) {
    closeFile();
  }
  if (!dirOpen.value) return;
  if (dropdown.value?.contains(target) || dirHeader.value?.contains(target)) {
    return;
  }
  closeDir();
}

function onKeyDown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    closeDir();
    closeFile();
    menuOpen.value = false;
    closeCtxMenu();
    return;
  }
  const inField = !!(e.target as HTMLElement | null)?.closest?.(
    "input, textarea",
  );
  if (!inField && fileView.value && (e.key === "PageDown" || e.key === "PageUp")) {
    e.preventDefault();
    const down = e.key === "PageDown";
    const region = effectiveRegion();
    navigate((g, s) => page(g, s, region, down ? 1 : -1));
  }
  if (!inField && fileView.value && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    e.preventDefault();
    const down = e.key === "ArrowDown";
    const region = effectiveRegion();
    navigate((g, s) => scroll(g, s, region, down ? 1 : -1));
  }
  if (!inField && fileView.value && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
    e.preventDefault();
    const overlay = fileOverlay.value;
    const charW = rowMeasure.value?.getBoundingClientRect().width || 8;
    if (overlay) overlay.scrollLeft += e.key === "ArrowRight" ? charW : -charW;
  }
  if (e.ctrlKey && !e.metaKey && (e.key === "c" || e.key === "C")) {
    const target = e.target as HTMLElement | null;
    if (!target?.closest?.(".ruby-console input")) {
      e.preventDefault();
      void consoleRef.value?.ctrlC();
    }
  }
}

function onFileWheel(e: WheelEvent) {
  if (!fileView.value || !filePaged.value) return;
  if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
  e.preventDefault();

  const regionEl = (e.target as HTMLElement | null)?.closest?.(
    "[data-region]",
  ) as HTMLElement | null;
  wheelRegion = (regionEl?.dataset.region as Region | undefined) ?? null;
  if (wheelRegion) activeRegion.value = wheelRegion;

  let delta: number;
  if (e.deltaMode === 1) {
    delta = e.deltaY;
  } else if (e.deltaMode === 2) {
    delta = e.deltaY * (paneRows.value - 4);
  } else {
    const rowHeight = rowMeasure.value?.getBoundingClientRect().height;
    delta = e.deltaY / (rowHeight && rowHeight > 0 ? rowHeight : 20);
  }
  wheelLines += delta;
  let steps = Math.trunc(wheelLines);
  if (steps === 0) return;
  wheelLines -= steps;
  steps = Math.max(-paneRows.value, Math.min(paneRows.value, steps));
  wheelSteps += steps;

  queueFileOp(async () => {
    const view = fileView.value;
    const total = Math.max(-paneRows.value, Math.min(paneRows.value, wheelSteps));
    wheelSteps = 0;
    const region = wheelRegion ?? effectiveRegion();
    if (!view || total === 0 || paneRows.value <= 0) return;
    await ensureLines(view, fileWindow(view));
    if (fileView.value?.fileId !== view.fileId) return;
    const g = fileGeom(view);
    pager.value = scroll(g, normalize(g, pager.value), region, total);
    await renderFile();
  });
}

const gridStyle = computed(() => ({
  gridTemplateColumns: colWidths.value
    .map((w) => `${w}px`)
    .join(" "),
  gridTemplateRows: `repeat(${rows.value}, auto)`,
  columnGap: `${columnGap.value}px`,
}));

let resizeObserver: ResizeObserver | null = null;
let unlistenMenuOpen: (() => void) | null = null;
let unlistenMenuBrowse: (() => void) | null = null;
let unlistenRuby: (() => void) | null = null;
const unlistenEditor: (() => void)[] = [];

onMounted(async () => {
  const root = document.documentElement;
  root.style.setProperty("--app-font-family", FONT_FAMILY);
  root.style.setProperty("--app-font-size", FONT_SIZE);

  try {
    cwd.value = await invoke<string>("current_dir");
  } catch (e) {
    cwd.value = String(e);
  }

  document.addEventListener("pointerdown", onDocPointerDown);
  document.addEventListener("keydown", onKeyDown);

  unlistenMenuOpen = await listen("menu-open", () => chooseDirectory());
  unlistenMenuBrowse = await listen("menu-browse-history", () => void browseHistory());
  void refreshHistoryAvailable();

  unlistenRuby = await listen<RubyEvent>("ruby-event", (e) => {
    const ev = e.payload;
    if (ev.type === "loggerNew") {
      loggers.open(ev.tag);
      pushLoggerLines(ev.tag);
    } else if (ev.type === "log") {
      if (loggers.log(ev.tag, ev.lines)) pushLoggerLines(ev.tag);
    }
  });

  unlistenEditor.push(
    await listen<LoggerReady>(LOGGER_CLEAR, (e) => {
      const tag = loggerTags.get(e.payload.label);
      if (tag == null) return;
      loggers.clear(tag);
      pushLoggerLines(tag);
    }),
  );

  unlistenEditor.push(
    await listen<LoggerReady>(LOGGER_READY, async (e) => {
      const tag = loggerTags.get(e.payload.label);
      if (tag == null) return;
      const entry = loggers.get(tag);
      await emitTo(e.payload.label, LOGGER_LINES, {
        tag,
        lines: entry ? [...entry.lines] : [],
      });
    }),
  );

  unlistenEditor.push(
    await listen<EditorReady>(EDITOR_READY, async (e) => {
      const def = editorDefs.get(e.payload.label);
      if (!def) return;
      await emitTo(e.payload.label, EDITOR_INIT, {
        name: def.name,
        area: def.area,
        mode: def.mode,
        code: def.code,
      });
    }),
  );
  unlistenEditor.push(
    await listen<EditorSave>(EDITOR_SAVE, async (e) => {
      const def = editorDefs.get(e.payload.label);
      const unavailable: SubmitResult = { ok: false, error: "console unavailable" };
      const r =
        def?.mode === "prompt"
          ? ((await consoleRef.value?.insert(e.payload.code)) ?? unavailable)
          : ((await consoleRef.value?.submit(e.payload.code)) ?? unavailable);
      await emitTo(e.payload.label, EDITOR_RESULT, r);
    }),
  );

  unlistenEditor.push(
    await listen<HistoryImportPayload>(HISTORY_IMPORT, (e) => {
      void importHistory(e.payload);
    }),
  );

  if (middlePane.value) {
    resizeObserver = new ResizeObserver(() => {
      if (dirOpen.value) recomputeLayout();
      if (fileView.value) computeFileRows();
    });
    resizeObserver.observe(middlePane.value);
  }
});

onUnmounted(() => {
  document.removeEventListener("pointerdown", onDocPointerDown);
  document.removeEventListener("keydown", onKeyDown);
  resizeObserver?.disconnect();
  unlistenMenuOpen?.();
  unlistenMenuBrowse?.();
  unlistenRuby?.();
  unlistenEditor.forEach((u) => u());
});
</script>

<template>
  <div ref="container" class="panes">
    <section class="pane side" :style="{ width: `${leftFraction * 100}%` }">
      <div class="area"><div v-if="!panes.requires.length" class="area-hint">Requires</div><VarList :entries="panes.requires" plain @restore="restoreEntry" @menu="(e, ev) => openCtxMenu('requires', e, ev)" /></div>
      <div class="area"><div v-if="!panes.vars.length" class="area-hint">Variables</div><VarList :entries="panes.vars" @restore="restoreEntry" @menu="(e, ev) => openCtxMenu('vars', e, ev)" /></div>
      <div class="area"><div v-if="!panes.classes.length" class="area-hint">Classes</div><CodeList :entries="panes.classes" @restore="restoreEntry" @menu="(e, ev) => openCtxMenu('classes', e, ev)" /></div>
    </section>
    <div class="divider">
      <div class="handle" @pointerdown.prevent="startDrag('left', $event)"></div>
    </div>
    <section ref="middlePane" class="pane middle">
      <div ref="dirHeader" class="dir-header">
        <span class="dir-path" @click="toggleDir">{{ cwd }}</span>
        <div class="header-end">
          <div v-if="dirOpen" class="dir-modes">
            <button
              class="mode-button"
              :class="{ active: dirMode === 'long' }"
              @click="setDirMode('long')"
            >Long</button>
            <button
              class="mode-button"
              :class="{ active: dirMode === 'tree' }"
              @click="setDirMode('tree')"
            >Tree</button>
          </div>
          <button
            ref="gearButton"
            class="gear-button"
            aria-label="Settings"
            @click="toggleMenu"
          >
            <GearIcon />
          </button>
        </div>
        <div v-if="menuOpen" ref="menuEl" class="dir-menu">
          <div class="menu-item" role="menuitem" @click="chooseDirectory">
            Open...
          </div>
          <div class="menu-item" role="menuitem" @click="restartRuby">
            Restart Ruby
          </div>
          <div
            class="menu-item"
            :class="{ disabled: !historyAvailable }"
            role="menuitem"
            :aria-disabled="!historyAvailable"
            @click="browseHistoryFromGear"
          >
            Browse History
          </div>
          <div class="menu-item" role="menuitem" @click="toggleLineWrap">
            Line wrap is {{ lineWrap ? "on" : "off" }}
          </div>
        </div>
      </div>
      <div ref="dirBody" class="dir-body">
        <RubyConsole
          ref="consoleRef"
          :suspended="dirOpen || !!fileView"
          @panes="panes = $event"
          @edit-lines="onEditLines"
        />
        <div v-if="dirOpen" ref="dropdown" class="dir-dropdown">
          <span ref="gapEl" class="gap-measure" aria-hidden="true">{{ "  " }}</span>
          <div v-if="dirError" class="dir-message">{{ dirError }}</div>
          <div v-else-if="!loading && listEmpty" class="dir-message">(empty)</div>
          <div
            v-else-if="!loading && dirMode === 'columns'"
            ref="gridEl"
            class="dir-grid"
            :class="{ measuring }"
            :style="gridStyle"
          >
            <FileName
              v-for="entry in entries"
              :key="entry.path"
              :name="displayName(entry)"
              :path="entry.path"
              :open="() => openEntry(entry)"
            />
          </div>
          <div v-else-if="!loading" class="dir-list">
            <div v-for="(row, i) in listRows" :key="i" class="dir-row">
              <template v-if="row.kind === 'entry'">
                <span class="cell perms">{{ row.entry.permissions }}</span>
                <span class="cell size">{{ formatSize(row.entry.size) }}</span>
                <span class="cell owner">{{ row.entry.owner }}</span>
                <span class="cell mtime">{{ formatMtime(row.entry.mtimeMs) }}</span>
                <span
                  class="cell name"
                  :style="{ paddingLeft: `${row.depth * 2}ch` }"
                ><FileName
                  :name="displayName(row.entry)"
                  :path="row.entry.path"
                  :open="() => openEntry(row.entry)"
                /></span>
              </template>
              <span
                v-else
                class="cell notice"
                :style="{ paddingLeft: `${row.depth * 2}ch` }"
              >{{ row.text }}</span>
            </div>
          </div>
        </div>
        <div
          v-if="fileView"
          ref="fileOverlay"
          class="dir-dropdown file-view"
          :class="{ paged: filePaged, wrap: lineWrap }"
          @wheel="onFileWheel"
        >
          <div ref="rowMeasure" class="file-row row-measure" aria-hidden="true">{{ " " }}</div>
          <div v-if="fileView.scanError" class="dir-message">{{ fileView.scanError }}</div>
          <div v-else-if="fileView.lineCount === 0" class="dir-message">(empty)</div>
          <div v-else ref="fileContentEl" class="file-content">
            <template
              v-for="(seg, si) in fileSegs"
              :key="seg.kind === 'bar' ? 'bar' : `seg-${si}`"
            >
              <div
                v-if="seg.kind === 'rows'"
                class="rows-clip"
                :data-region="seg.region"
                :style="{ height: `${seg.rows * fileRowH}px` }"
                @pointerdown="seg.region && (activeRegion = seg.region)"
              >
                <div :style="{ marginTop: `${-seg.row * fileRowH}px` }">
                  <div
                    v-for="line in seg.lines"
                    :key="line.index"
                    class="file-line"
                  >
                    <div
                      class="line-num"
                      :style="{ width: `${lineDigits}ch` }"
                    >{{ line.numberLabel }}</div>
                    <div class="file-row line-text"><template v-if="line.match">{{ line.text.slice(0, line.match.col) }}<span class="match">{{ line.text.slice(line.match.col, line.match.col + line.match.len) }}</span>{{ line.text.slice(line.match.col + line.match.len) }}</template><template v-else>{{ line.text || " " }}</template></div>
                  </div>
                </div>
              </div>
              <div
                v-else
                class="file-row file-bar"
                :style="{ height: `${fileRowH}px`, width: fileBarWidth > 0 ? `${fileBarWidth}px` : '100%' }"
              >
                <span
                  class="bar-handle"
                  title="Drag to move the split"
                  @pointerdown.prevent="startBarDrag"
                >↕</span>
                <span class="bar-label">Search</span>
                <input
                  v-model="searchQuery"
                  class="bar-input"
                  type="text"
                  @keydown="onSearchKey"
                />
                <button
                  class="bar-toggle"
                  :class="{ on: searchRegex }"
                  :aria-pressed="searchRegex"
                  title="Regular expression"
                  @click="searchRegex = !searchRegex"
                >.*</button>
                <button
                  class="bar-toggle"
                  :class="{ on: searchCase }"
                  :aria-pressed="searchCase"
                  title="Match case"
                  @click="searchCase = !searchCase"
                >aA</button>
                <button
                  class="bar-button"
                  title="Find next"
                  @click="runSearch(false)"
                >↓</button>
                <button
                  class="bar-button"
                  title="Find previous"
                  @click="runSearch(true)"
                >↑</button>
                <span class="bar-status">{{ searchStatus }}</span>
                <span class="bar-spacer"></span>
                <button
                  class="bar-button"
                  title="Upper pane to top"
                  @click="scrollTopToStart"
                >⇈</button>
                <button
                  class="bar-button"
                  title="Lower pane to bottom"
                  @click="scrollBottomToEnd"
                >⇊</button>
                <span
                  class="bar-handle"
                  title="Drag to move the split"
                  @pointerdown.prevent="startBarDrag"
                >↕</span>
              </div>
            </template>
          </div>
        </div>
      </div>
    </section>
    <div class="divider">
      <div class="handle" @pointerdown.prevent="startDrag('right', $event)"></div>
    </div>
    <section class="pane side" :style="{ width: `${rightFraction * 100}%` }">
      <div class="area"><div v-if="!panes.methods.length" class="area-hint">Functions</div><CodeList :entries="panes.methods" @restore="restoreEntry" @menu="(e, ev) => openCtxMenu('methods', e, ev)" /></div>
      <div class="area logger-area">
        <div v-if="!loggers.entries.length" class="area-hint">Logger</div>
        <div
          v-for="entry in loggers.entries"
          :key="entry.tag"
          class="logger-pane"
          @contextmenu.prevent="openLoggerCtxMenu(entry.tag, $event)"
        >
          <div class="logger-tag" @dblclick="onLoggerDblClick(entry.tag)">{{ entry.tag }}</div>
          <LoggerLinesView class="logger-body" :lines="entry.lines" />
        </div>
      </div>
    </section>
    <div
      v-if="ctxMenu"
      ref="ctxMenuEl"
      class="ctx-menu"
      :style="{ left: `${ctxMenu.x}px`, top: `${ctxMenu.y}px` }"
    >
      <template v-if="ctxMenu.kind === 'pane'">
        <div class="menu-item" role="menuitem" @click="editCtxEntry">Edit</div>
        <div class="menu-item" role="menuitem" @click="removeCtxEntry">Remove</div>
      </template>
      <template v-else>
        <div class="menu-item" role="menuitem" @click="openLoggerCtx">Open</div>
        <div class="menu-item" role="menuitem" @click="clearLoggerCtx">Clear</div>
        <div class="menu-item" role="menuitem" @click="removeLoggerCtx">Remove</div>
      </template>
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

body.dragging {
  cursor: col-resize;
  user-select: none;
}

.panes {
  display: flex;
  height: 100%;
}

.pane {
  flex: none;
  min-width: 0;
  overflow: auto;
}

.pane.middle {
  flex: 1;
  display: flex;
  flex-direction: column;
  position: relative;
  overflow: hidden;
}

.pane.side {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.area {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 8px;
}

.area + .area {
  border-top: 1px solid #888;
}

.area-hint {
  color: #777;
  user-select: none;
}

.logger-area {
  display: flex;
  flex-direction: column;
  padding: 0;
  overflow: hidden;
}

.logger-area .area-hint {
  padding: 4px 8px;
}

.logger-pane {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.logger-pane + .logger-pane {
  border-top: 1px solid #888;
}

.logger-tag {
  flex: none;
  padding: 4px 8px 0;
  color: #777;
  user-select: none;
}

.logger-body {
  flex: 1 1 0;
  min-height: 0;
}

.dir-header {
  flex: none;
  position: relative;
  display: flex;
  align-items: center;
  padding: 0 8px;
  border-bottom: 1px solid #888;
}

.dir-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.header-end {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 4px;
  padding-right: 8px;
  background-color: #f6f6f6;
  pointer-events: none;
}

.header-end > * {
  pointer-events: auto;
}

.dir-modes {
  display: flex;
  gap: 4px;
}

.mode-button {
  border: 1px solid #888;
  border-radius: 4px;
  background: none;
  color: inherit;
  font: inherit;
  font-size: 0.75em;
  padding: 0 6px;
  cursor: pointer;
}

.mode-button:hover {
  background-color: rgba(128, 128, 128, 0.2);
}

.mode-button.active {
  background-color: rgba(128, 128, 128, 0.35);
}

.gear-button {
  flex: none;
  display: flex;
  align-items: center;
  border: none;
  background: none;
  color: inherit;
  font: inherit;
  padding: 0 2px;
  cursor: pointer;
}

.gear-button:hover {
  opacity: 0.7;
}

.dir-menu {
  position: absolute;
  top: 100%;
  right: 0;
  z-index: 3;
  padding: 4px;
  background-color: #f6f6f6;
  border: 1px solid #888;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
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

.menu-item.disabled,
.menu-item.disabled:hover {
  opacity: 0.38;
  cursor: default;
  background-color: transparent;
}

.dir-body {
  flex: 1;
  position: relative;
  min-height: 0;
}

.dir-dropdown {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  max-height: 100%;
  overflow-y: auto;
  scrollbar-gutter: stable;
  padding: 4px 8px;
  background-color: #f6f6f6;
  border-bottom: 1px solid #888;
  z-index: 2;
}

.file-view {
  overflow-x: auto;
}

.file-view.paged {
  overflow-y: hidden;
}

.file-content {
  width: max-content;
  min-width: 100%;
}

.file-view.wrap {
  overflow-x: hidden;
}

.file-view.wrap .file-content {
  width: 100%;
  min-width: 0;
}

.file-view.wrap .file-content .file-row {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.file-view.wrap .file-content .file-row.file-bar {
  white-space: nowrap;
}

.rows-clip {
  display: flow-root;
  overflow: clip;
}

.file-line {
  display: flex;
  align-items: stretch;
}

.line-num {
  flex: none;
  box-sizing: content-box;
  text-align: right;
  padding-right: 0.5ch;
  border-right: 1px solid #0f0f0f;
  white-space: pre;
  user-select: none;
  position: sticky;
  left: 0;
  z-index: 1;
  background-color: #f6f6f6;
  box-shadow: -8px 0 0 #f6f6f6;
}

.line-text {
  flex: 1;
  min-width: 0;
  padding-left: 0.5ch;
}

.file-row {
  white-space: pre;
}

.row-measure {
  position: absolute;
  visibility: hidden;
  pointer-events: none;
}

.file-bar {
  position: sticky;
  left: 0;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 0.5ch;
  overflow: hidden;
  white-space: nowrap;
  border-top: 1px solid #0f0f0f;
  border-bottom: 1px solid #0f0f0f;
  user-select: none;
}

.bar-handle {
  flex: none;
  align-self: stretch;
  display: flex;
  align-items: center;
  padding: 0 2px;
  color: #f6f6f6;
  background-color: #0f0f0f;
  cursor: ns-resize;
  touch-action: none;
}

.bar-label {
  flex: none;
}

.bar-input {
  flex: none;
  width: 18ch;
  min-width: 0;
  font: inherit;
  color: inherit;
  background: none;
  border: none;
  border-bottom: 1px solid #888;
  padding: 0;
  margin: 0;
  outline: none;
}

.bar-button {
  flex: none;
  font: inherit;
  line-height: 1;
  color: inherit;
  background: none;
  border: none;
  padding: 0 2px;
  cursor: pointer;
}

.bar-button:hover {
  opacity: 0.7;
}

.bar-toggle {
  flex: none;
  box-sizing: border-box;
  font: inherit;
  line-height: 1;
  color: #0f0f0f;
  background-color: #f6f6f6;
  border: 1px solid #0f0f0f;
  padding: 0 2px;
  cursor: pointer;
}

.bar-toggle.on {
  color: #f6f6f6;
  background-color: #0f0f0f;
}

.bar-status {
  flex: none;
  color: #777;
}

.bar-spacer {
  flex: 1;
}

.match {
  color: #f6f6f6;
  background-color: #0f0f0f;
}

.dir-grid {
  display: grid;
  grid-auto-flow: column;
  justify-items: start;
}

.dir-grid.measuring {
  display: flex;
  flex-wrap: nowrap;
  visibility: hidden;
}

.dir-grid.measuring > * {
  flex: none;
}

.dir-list {
  display: grid;
  grid-template-columns: repeat(4, max-content) max-content;
  column-gap: 1ch;
  width: max-content;
  min-width: 100%;
}

.dir-row {
  display: contents;
}

.dir-row .cell {
  white-space: pre;
}

.dir-row .size {
  text-align: right;
}

.dir-row .notice {
  grid-column: 1 / -1;
  color: #777;
}

.gap-measure {
  position: absolute;
  visibility: hidden;
  white-space: pre;
  pointer-events: none;
}

.divider {
  position: relative;
  flex: none;
  width: 1px;
  background-color: #888;
}

.handle {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 6px;
  height: 40px;
  transform: translate(-50%, -50%);
  background-color: #888;
  border-radius: 3px;
  cursor: col-resize;
  z-index: 1;
  touch-action: none;
}

.handle:hover {
  background-color: #555;
}

@media (prefers-color-scheme: dark) {
  body {
    color: #f6f6f6;
    background-color: #2f2f2f;
  }

  .dir-header,
  .dir-dropdown {
    border-bottom-color: #777;
  }

  .area + .area {
    border-top-color: #777;
  }

  .logger-pane + .logger-pane {
    border-top-color: #777;
  }

  .area-hint,
  .logger-tag {
    color: #999;
  }

  .dir-dropdown {
    background-color: #2f2f2f;
  }

  .header-end {
    background-color: #2f2f2f;
  }

  .mode-button {
    border-color: #777;
  }

  .dir-row .notice {
    color: #999;
  }

  .dir-menu,
  .ctx-menu {
    background-color: #2f2f2f;
    border-color: #777;
  }

  .file-bar {
    border-top-color: #f6f6f6;
    border-bottom-color: #f6f6f6;
  }

  .bar-handle {
    color: #2f2f2f;
    background-color: #f6f6f6;
  }

  .bar-input {
    border-bottom-color: #777;
  }

  .bar-toggle {
    color: #f6f6f6;
    background-color: #2f2f2f;
    border-color: #f6f6f6;
  }

  .bar-toggle.on {
    color: #2f2f2f;
    background-color: #f6f6f6;
  }

  .bar-status {
    color: #999;
  }

  .match {
    color: #2f2f2f;
    background-color: #f6f6f6;
  }

  .line-num {
    background-color: #2f2f2f;
    box-shadow: -8px 0 0 #2f2f2f;
    border-right-color: #f6f6f6;
  }

  .divider,
  .handle {
    background-color: #777;
  }

  .handle:hover {
    background-color: #aaa;
  }
}
</style>
