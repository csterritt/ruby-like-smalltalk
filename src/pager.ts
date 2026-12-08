export interface Pos {
  line: number;
  row: number; // wrapped row within `line`
}

export interface Geom {
  L: number; // line count
  N: number; // pane rows
  height: (line: number) => number; // screen rows of a line, >= 1
}

// One bar splits the pane: `split` text rows above it, N-1-split below.
// Each region is an independent window into the file.
export interface PagerState {
  split: number; // text rows above the bar, 0..N-1
  top: Pos;
  bottom: Pos;
  bottomAtEnd: boolean; // bottom region is anchored to EOF
}

export type Region = "top" | "bottom";

export type Segment =
  | { kind: "rows"; region?: Region; line: number; row: number; rows: number }
  | { kind: "bar" };

function cmpPos(a: Pos, b: Pos): number {
  return a.line - b.line || a.row - b.row;
}

function endPos(g: Geom): Pos {
  return { line: g.L, row: 0 };
}

export function isPaged(g: Geom): boolean {
  if (g.N < 3) return false;
  let total = 0;
  for (let i = 0; i < g.L; i++) {
    total += g.height(i);
    if (total > g.N) return true;
  }
  return false;
}

export function advance(g: Geom, p: Pos, k: number): Pos {
  if (g.L <= 0) return { line: 0, row: 0 };
  let { line, row } = p;
  while (k > 0 && line < g.L - 1) {
    const take = Math.min(k, g.height(line) - row);
    row += take;
    k -= take;
    if (row === g.height(line)) {
      line++;
      row = 0;
    }
  }
  if (line === g.L - 1 && k > 0) {
    row = Math.min(row + k, g.height(line) - 1);
  }
  return { line, row };
}

export function retreat(g: Geom, p: Pos, k: number): Pos {
  if (g.L <= 0) return { line: 0, row: 0 };
  let { line, row } = p;
  if (line >= g.L) {
    line = g.L - 1;
    row = g.height(line);
  }
  while (k > 0 && !(line === 0 && row === 0)) {
    if (row === 0) {
      line--;
      row = g.height(line);
    }
    const take = Math.min(k, row);
    row -= take;
    k -= take;
  }
  return { line, row };
}

// Earliest start from which `rows` rows reach EOF: any start after this
// would run the region past the last row of the file.
function maxStart(g: Geom, rows: number): Pos {
  return retreat(g, endPos(g), rows);
}

function clampStart(g: Geom, p: Pos, rows: number): Pos {
  if (g.L <= 0) return { line: 0, row: 0 };
  const line = Math.min(Math.max(p.line, 0), g.L - 1);
  const row = Math.min(Math.max(p.row, 0), g.height(line) - 1);
  const mp = maxStart(g, rows);
  return cmpPos({ line, row }, mp) > 0 ? mp : { line, row };
}

function bottomRows(g: Geom, s: PagerState): number {
  return g.N - 1 - s.split;
}

function regionRows(g: Geom, s: PagerState, region: Region): number {
  return region === "top" ? s.split : bottomRows(g, s);
}

// Rows of the file from `from` up to (not including) `to`, assuming
// from <= to.
function rowsBetween(g: Geom, from: Pos, to: Pos): number {
  let total = 0;
  for (let i = from.line; i < to.line && i < g.L; i++) {
    total += g.height(i) - (i === from.line ? from.row : 0);
  }
  if (to.line < g.L) total += to.row;
  return total;
}

export function initialState(g: Geom): PagerState {
  return {
    split: Math.max(0, g.N - 2),
    top: { line: 0, row: 0 },
    bottom: retreat(g, endPos(g), 1),
    bottomAtEnd: true,
  };
}

export function normalize(g: Geom, s: PagerState): PagerState {
  const split = Math.min(Math.max(s.split, 0), Math.max(0, g.N - 1));
  const top = clampStart(g, s.top, split);
  const brows = g.N - 1 - split;
  const bottom = s.bottomAtEnd
    ? maxStart(g, brows)
    : clampStart(g, s.bottom, brows);
  return { split, top, bottom, bottomAtEnd: s.bottomAtEnd };
}

// Curtain move: the top region keeps its start, the bottom region keeps
// its end, and the bar slides between them.
export function setSplit(g: Geom, s: PagerState, split: number): PagerState {
  const next = Math.min(Math.max(split, 0), Math.max(0, g.N - 1));
  const bottomEnd = s.bottomAtEnd
    ? endPos(g)
    : advance(g, s.bottom, bottomRows(g, s));
  const bottom = retreat(g, bottomEnd, g.N - 1 - next);
  return normalize(g, {
    split: next,
    top: s.top,
    bottom,
    bottomAtEnd: s.bottomAtEnd,
  });
}

export function scroll(
  g: Geom,
  s: PagerState,
  region: Region,
  k: number,
): PagerState {
  const rows = regionRows(g, s, region);
  const start = region === "top" ? s.top : s.bottom;
  const moved =
    k >= 0 ? advance(g, start, k) : retreat(g, start, -k);
  const clamped = clampStart(g, moved, rows);
  if (region === "top") {
    return { ...s, top: clamped };
  }
  return {
    ...s,
    bottom: clamped,
    bottomAtEnd: cmpPos(clamped, maxStart(g, rows)) === 0,
  };
}

export function page(
  g: Geom,
  s: PagerState,
  region: Region,
  dir: 1 | -1,
): PagerState {
  const rows = regionRows(g, s, region);
  return scroll(g, s, region, dir * Math.max(1, rows - 1));
}

// Make `line` fully visible in `region`. If the region has no rows the
// other region is used instead.
export function reveal(
  g: Geom,
  s: PagerState,
  region: Region,
  line: number,
): PagerState {
  const rows = regionRows(g, s, region);
  if (rows <= 0) {
    const other: Region = region === "top" ? "bottom" : "top";
    return regionRows(g, s, other) > 0
      ? reveal(g, s, other, line)
      : s;
  }
  const target = Math.min(Math.max(line, 0), Math.max(0, g.L - 1));
  const start = region === "top" ? s.top : s.bottom;
  const lineEnd: Pos =
    target + 1 < g.L
      ? { line: target + 1, row: 0 }
      : { line: g.L, row: 0 };
  const visible =
    cmpPos(start, { line: target, row: 0 }) <= 0 &&
    rowsBetween(g, start, lineEnd) <= rows &&
    // the line must also fit before EOF within the region
    cmpPos(start, maxStart(g, rows)) <= 0;
  let next = s;
  if (!visible) {
    const clamped = clampStart(g, { line: target, row: 0 }, rows);
    next =
      region === "top" ? { ...s, top: clamped } : { ...s, bottom: clamped };
  }
  const brows = bottomRows(g, next);
  return {
    ...next,
    bottomAtEnd: cmpPos(next.bottom, maxStart(g, brows)) === 0,
  };
}

export function toTop(g: Geom, s: PagerState): PagerState {
  return normalize(g, { ...s, top: { line: 0, row: 0 } });
}

export function toBottom(g: Geom, s: PagerState): PagerState {
  return normalize(g, {
    ...s,
    bottom: retreat(g, endPos(g), bottomRows(g, s)),
    bottomAtEnd: true,
  });
}

export function layout(g: Geom, s: PagerState): Segment[] {
  if (!isPaged(g)) {
    let total = 0;
    for (let i = 0; i < g.L; i++) total += g.height(i);
    return [{ kind: "rows", line: 0, row: 0, rows: total }];
  }
  const segs: Segment[] = [];
  if (s.split > 0) {
    segs.push({
      kind: "rows",
      region: "top",
      line: s.top.line,
      row: s.top.row,
      rows: s.split,
    });
  }
  segs.push({ kind: "bar" });
  const brows = bottomRows(g, s);
  if (brows > 0) {
    segs.push({
      kind: "rows",
      region: "bottom",
      line: s.bottom.line,
      row: s.bottom.row,
      rows: brows,
    });
  }
  return segs;
}

// Line indices that a rows segment touches.
export function runLines(
  g: Geom,
  seg: { line: number; row: number; rows: number },
): number[] {
  const lines: number[] = [];
  let { line, row } = seg;
  let left = seg.rows;
  while (left > 0 && line < g.L) {
    lines.push(line);
    left -= Math.min(left, g.height(line) - row);
    line++;
    row = 0;
  }
  return lines;
}
