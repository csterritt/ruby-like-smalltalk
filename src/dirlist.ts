export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
  isLink: boolean;
  linkTarget?: string;
  permissions: string;
  size: number;
  owner: string;
  mtimeMs: number;
}

export interface TreeEntry extends DirEntry {
  children?: TreeEntry[];
  hiddenChildren?: number;
}

export interface TreeRoot {
  items: TreeEntry[];
  hiddenChildren?: number;
}

export type DirRow =
  | { kind: "entry"; entry: DirEntry; depth: number }
  | { kind: "notice"; text: string; depth: number };

export type DirMode = "columns" | "long" | "tree";

export function compareEntries(a: DirEntry, b: DirEntry): number {
  return (
    Number(b.name === "..") - Number(a.name === "..") ||
    a.name.localeCompare(b.name)
  );
}

export function sortTree(entries: TreeEntry[]): TreeEntry[] {
  entries.sort(compareEntries);
  for (const e of entries) {
    if (e.children) sortTree(e.children);
  }
  return entries;
}

function hiddenNotice(hidden: number, depth: number): DirRow {
  return {
    kind: "notice",
    text: `(${hidden} more ${hidden === 1 ? "entry" : "entries"} not displayed)`,
    depth,
  };
}

export function flattenTree(
  entries: TreeEntry[],
  rootHidden?: number
): DirRow[] {
  const rows: DirRow[] = [];
  const walk = (list: TreeEntry[], depth: number) => {
    for (const e of list) {
      rows.push({ kind: "entry", entry: e, depth });
      if (e.children) walk(e.children, depth + 1);
      if (e.hiddenChildren) rows.push(hiddenNotice(e.hiddenChildren, depth + 1));
    }
  };
  walk(entries, 0);
  if (rootHidden) rows.push(hiddenNotice(rootHidden, 0));
  return rows;
}

export function displayName(entry: DirEntry): string {
  if (entry.isLink && entry.linkTarget) {
    return `${entry.name} -> ${entry.linkTarget}`;
  }
  return entry.isDir ? entry.name + "/" : entry.name;
}

const SIZE_UNITS = ["K", "M", "G", "T", "P", "E", "Z", "Y"];

export function formatSize(size: number): string {
  if (size < 1000) return `${size} `;
  let scaled = size;
  let unit = -1;
  while (scaled >= 1000 && unit < SIZE_UNITS.length - 1) {
    scaled /= 1000;
    unit += 1;
  }
  return `${Math.floor(scaled)}${SIZE_UNITS[unit]}`;
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const SIX_MONTHS_MS = 182 * 24 * 60 * 60 * 1000;
const FUTURE_MS = 60 * 60 * 1000;

// `ls -l` style timestamp: "Mon  d HH:MM" for recent files,
// "Mon  d  YYYY" for old or future-dated files.
export function formatMtime(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const month = MONTHS[d.getMonth()];
  const day = String(d.getDate()).padStart(2, " ");
  if (ms > now + FUTURE_MS || now - ms > SIX_MONTHS_MS) {
    return `${month} ${day}  ${d.getFullYear()}`;
  }
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${month} ${day} ${hh}:${mm}`;
}
