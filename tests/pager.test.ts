import { describe, expect, test } from "bun:test";
import {
  advance,
  initialState,
  isPaged,
  layout,
  normalize,
  page,
  retreat,
  reveal,
  runLines,
  scroll,
  setSplit,
  toBottom,
  toTop,
  type Geom,
  type PagerState,
  type Pos,
  type Segment,
} from "../src/pager";

// ---- Helpers ----

function geomOf(heights: number[], N: number): Geom {
  return { L: heights.length, N, height: (i) => heights[i] };
}

function flat(L: number, N: number): Geom {
  return geomOf(new Array<number>(L).fill(1), N);
}

const at = (line: number, row = 0): Pos => ({ line, row });

function state(split: number, top: Pos, bottom: Pos, bottomAtEnd = false): PagerState {
  return { split, top, bottom, bottomAtEnd };
}

// Expand a layout into per-row entries; the bar counts as one row.
function expand(g: Geom, segs: Segment[]): string[] {
  const out: string[] = [];
  for (const seg of segs) {
    if (seg.kind === "bar") {
      out.push("bar");
      continue;
    }
    let { line, row } = seg;
    let left = seg.rows;
    while (left > 0) {
      out.push(`${seg.region ?? "all"}:L${line}r${row}`);
      left--;
      row++;
      if (row === g.height(line)) {
        line++;
        row = 0;
      }
    }
  }
  return out;
}

function segRowsTotal(segs: Segment[]): number {
  return segs.reduce((n, s) => n + (s.kind === "bar" ? 1 : s.rows), 0);
}

// Last pos in the file (advance stops there).
function lastPos(g: Geom): Pos {
  return retreat(g, { line: g.L, row: 0 }, 1);
}

function posCmp(a: Pos, b: Pos): number {
  return a.line - b.line || a.row - b.row;
}

// ---- isPaged ----

describe("isPaged", () => {
  test("short file is not paged", () => {
    expect(isPaged(flat(5, 10))).toBe(false);
    expect(isPaged(flat(10, 10))).toBe(false);
    expect(isPaged(flat(11, 10))).toBe(true);
  });

  test("N < 3 is never paged", () => {
    for (let N = 0; N < 3; N++) {
      expect(isPaged(flat(50, N))).toBe(false);
    }
    expect(isPaged(flat(50, 3))).toBe(true);
  });

  test("wrapped rows count", () => {
    const g = geomOf([3, 3, 3], 8); // total 9 > 8
    expect(isPaged(g)).toBe(true);
    expect(isPaged(geomOf([3, 3, 2], 8))).toBe(false);
  });
});

// ---- layout ----

describe("layout", () => {
  test("non-paged file is a single region-less rows segment", () => {
    const g = geomOf([2, 1, 3, 1], 10);
    expect(layout(g, state(4, at(0), at(5)))).toEqual([
      { kind: "rows", line: 0, row: 0, rows: 7 },
    ]);
  });

  test("paged layout: top rows + bar + bottom rows sum to N", () => {
    const g = flat(30, 10);
    const s = normalize(g, state(6, at(2), at(20)));
    const segs = layout(g, s);
    expect(segs).toEqual([
      { kind: "rows", region: "top", line: 2, row: 0, rows: 6 },
      { kind: "bar" },
      { kind: "rows", region: "bottom", line: 20, row: 0, rows: 3 },
    ]);
    expect(segRowsTotal(segs)).toBe(10);
  });

  test("0-row regions are omitted", () => {
    const g = flat(30, 10);
    const top0 = layout(g, normalize(g, state(0, at(0), at(20))));
    expect(top0).toEqual([
      { kind: "bar" },
      { kind: "rows", region: "bottom", line: 20, row: 0, rows: 9 },
    ]);
    const bottom0 = layout(g, normalize(g, state(9, at(0), at(25))));
    expect(bottom0).toEqual([
      { kind: "rows", region: "top", line: 0, row: 0, rows: 9 },
      { kind: "bar" },
    ]);
    for (const segs of [top0, bottom0]) expect(segRowsTotal(segs)).toBe(10);
  });

  test("layout rows never run past EOF", () => {
    const g = flat(20, 10);
    const s = normalize(g, state(5, at(18), at(18)));
    const segs = layout(g, s);
    for (const seg of segs) {
      if (seg.kind !== "rows") continue;
      const lines = runLines(g, seg);
      const end = advance(g, at(seg.line, seg.row), seg.rows);
      expect(end.line).toBeLessThan(g.L);
      expect(lines.length).toBeGreaterThan(0);
    }
  });
});

// ---- initialState / normalize ----

describe("initialState", () => {
  test("bar sits above the last file row", () => {
    const g = flat(30, 10);
    const s = initialState(g);
    expect(s.split).toBe(8);
    expect(s.top).toEqual(at(0, 0));
    expect(s.bottom).toEqual(lastPos(g)); // {29,0}
    expect(s.bottomAtEnd).toBe(true);
    const segs = layout(g, s);
    expect(segs[segs.length - 1]).toEqual({
      kind: "rows",
      region: "bottom",
      line: 29,
      row: 0,
      rows: 1,
    });
  });

  test("wrapped last line shows its last row", () => {
    const g = geomOf([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 4], 6);
    const s = initialState(g);
    expect(s.bottom).toEqual(at(11, 3));
  });
});

describe("normalize", () => {
  const g = flat(20, 10);

  test("clamps split to [0, N-1]", () => {
    expect(normalize(g, state(-3, at(0), at(5))).split).toBe(0);
    expect(normalize(g, state(50, at(0), at(5))).split).toBe(9);
  });

  test("clamps region starts so they never show past EOF", () => {
    const s = normalize(g, state(5, at(19), at(19)));
    // top region is 5 rows: latest start is line 15
    expect(s.top).toEqual(at(15));
    // bottom region is 4 rows: latest start is line 16
    expect(s.bottom).toEqual(at(16));
  });

  test("bottomAtEnd re-anchors bottom to EOF as L grows", () => {
    const s0 = initialState(g);
    expect(s0.bottom).toEqual(at(19));
    // File grows to 30 lines; same state re-normalizes onto the new EOF.
    const g2 = flat(30, 10);
    const s1 = normalize(g2, s0);
    expect(s1.bottom).toEqual(lastPos(g2));
    expect(s1.bottomAtEnd).toBe(true);
  });

  test("bottom not at end stays put", () => {
    const s = normalize(g, state(5, at(0), at(8), false));
    expect(s.bottom).toEqual(at(8));
  });

  test("wrapped clamp uses rows not lines", () => {
    const wg = geomOf([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 4], 8);
    // bottom region of 3 rows can start at row 1 of the last line
    const s = normalize(wg, state(4, at(0), at(10, 3)));
    expect(s.bottom).toEqual(at(10, 1));
  });
});

// ---- setSplit (curtain) ----

describe("setSplit", () => {
  const g = flat(30, 10);

  test("dragging up reveals more of the bottom region above its old start", () => {
    // bottom region of 2 rows ending at line 10 (start 9).
    const s = normalize(g, state(7, at(0), at(9)));
    const s2 = setSplit(g, s, 4);
    // bottom keeps its end (after line 10), now shows 5 rows: 6..10
    expect(s2.bottom).toEqual(at(6));
    expect(s2.split).toBe(4);
    expect(s2.top).toEqual(at(0));
  });

  test("dragging down shrinks the bottom region keeping its end", () => {
    const s = normalize(g, state(4, at(0), at(6)));
    const s2 = setSplit(g, s, 8);
    expect(s2.bottom).toEqual(at(10)); // 1 row, still ending after line 10
    expect(s2.top).toEqual(at(0));
  });

  test("bottomAtEnd keeps bottom anchored to EOF while dragging", () => {
    const s = initialState(g); // bottomAtEnd, bottom = {29}
    const s2 = setSplit(g, s, 3);
    expect(s2.bottom).toEqual(at(24)); // 6 rows: 24..29
    expect(s2.bottomAtEnd).toBe(true);
  });

  test("clamps split", () => {
    const s = initialState(g);
    expect(setSplit(g, s, -5).split).toBe(0);
    expect(setSplit(g, s, 99).split).toBe(9);
  });
});

// ---- scroll / page ----

describe("scroll", () => {
  const g = flat(30, 10);

  test("moves a region independently", () => {
    const s = normalize(g, state(5, at(0), at(20)));
    const s2 = scroll(g, s, "top", 3);
    expect(s2.top).toEqual(at(3));
    expect(s2.bottom).toEqual(at(20));
    const s3 = scroll(g, s2, "bottom", -5);
    expect(s3.bottom).toEqual(at(15));
    expect(s3.top).toEqual(at(3));
  });

  test("clamps at the start and at EOF", () => {
    const s = normalize(g, state(5, at(0), at(20)));
    expect(scroll(g, s, "top", -10).top).toEqual(at(0));
    // top region of 5 rows: max start is line 25
    expect(scroll(g, s, "top", 100).top).toEqual(at(25));
    // bottom region of 4 rows: max start is line 26
    expect(scroll(g, s, "bottom", 100).bottom).toEqual(at(26));
  });

  test("bottomAtEnd tracks whether bottom reaches EOF", () => {
    const s = normalize(g, state(5, at(0), at(20)));
    const down = scroll(g, s, "bottom", 100);
    expect(down.bottomAtEnd).toBe(true);
    const up = scroll(g, down, "bottom", -1);
    expect(up.bottomAtEnd).toBe(false);
    expect(up.bottom).toEqual(at(25));
  });

  test("wrapped rows", () => {
    const wg = geomOf([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 5], 8);
    const s = normalize(wg, state(4, at(0), at(10)));
    // bottom region 3 rows; scroll down 5 -> lands inside the tall last line
    const s2 = scroll(wg, s, "bottom", 5);
    expect(s2.bottom).toEqual(at(15, 0));
    expect(s2.bottomAtEnd).toBe(false);
    // Two more rows and the region's end reaches EOF.
    const s3 = scroll(wg, s2, "bottom", 2);
    expect(s3.bottom).toEqual(at(15, 2));
    expect(s3.bottomAtEnd).toBe(true);
  });
});

describe("page", () => {
  const g = flat(40, 10);

  test("pages by regionRows - 1", () => {
    const s = normalize(g, state(5, at(0), at(20)));
    expect(page(g, s, "top", 1).top).toEqual(at(4)); // 5-1
    expect(page(g, s, "bottom", 1).bottom).toEqual(at(23)); // 20 + (4-1)
    expect(page(g, s, "top", -1).top).toEqual(at(0)); // clamps
  });

  test("pages at least one row", () => {
    const s = normalize(g, state(9, at(0), at(20))); // bottom has 0 rows -> top path
    const s2 = page(g, s, "top", 1);
    expect(s2.top).toEqual(at(8));
  });
});

// ---- reveal ----

describe("reveal", () => {
  const g = flat(30, 10);

  test("no-op when the line is fully visible", () => {
    const s = normalize(g, state(5, at(3), at(20)));
    expect(reveal(g, s, "top", 5)).toEqual(s);
    expect(reveal(g, s, "bottom", 22)).toEqual(s);
  });

  test("moves region start to the line when not visible", () => {
    const s = normalize(g, state(5, at(0), at(20)));
    const s2 = reveal(g, s, "top", 8);
    expect(s2.top).toEqual(at(8));
  });

  test("partially visible line counts as not visible", () => {
    const s = normalize(g, state(5, at(0), at(20))); // top shows 0..4
    const s2 = reveal(g, s, "top", 4); // line 4 is visible -> no-op
    expect(s2).toEqual(s);
    const s3 = reveal(g, s, "top", 5);
    expect(s3.top).toEqual(at(5));
  });

  test("wrapped line must be fully visible", () => {
    const wg = geomOf([1, 1, 1, 1, 1, 1, 3, 1, 1, 1, 1, 1, 1, 1], 8);
    // top region 4 rows starting at line 3 covers lines 3,4,5 and row 0 of line 6
    const s = normalize(wg, state(4, at(3), at(10)));
    const s2 = reveal(wg, s, "top", 6); // line 6 is 3 rows, only row 0 visible
    expect(s2.top).toEqual(at(6));
  });

  test("clamps reveal near EOF", () => {
    const s = normalize(g, state(5, at(0), at(20)));
    const s2 = reveal(g, s, "top", 29);
    expect(s2.top).toEqual(at(25)); // 5 rows ending at EOF
  });

  test("0-row region falls back to the other region", () => {
    const s = normalize(g, state(0, at(0), at(20))); // top has 0 rows
    const s2 = reveal(g, s, "top", 8);
    expect(s2.bottom).toEqual(at(8));
    const s3 = normalize(g, state(9, at(0), at(25))); // bottom has 0 rows
    const s4 = reveal(g, s3, "bottom", 12);
    expect(s4.top).toEqual(at(12));
  });

  test("recomputes bottomAtEnd", () => {
    const s = normalize(g, state(5, at(0), at(20)));
    expect(s.bottomAtEnd).toBe(false);
    const s2 = reveal(g, s, "bottom", 29);
    expect(s2.bottom).toEqual(at(26)); // 4 rows ending at EOF
    expect(s2.bottomAtEnd).toBe(true);
  });
});

// ---- toTop / toBottom ----

describe("toTop / toBottom", () => {
  const g = flat(30, 10);

  test("toTop resets the top region after scrolling", () => {
    const s = normalize(g, state(5, at(0), at(20)));
    const scrolled = scroll(g, s, "top", 10);
    expect(scrolled.top).toEqual(at(10));
    const back = toTop(g, scrolled);
    expect(back.top).toEqual(at(0));
    expect(back.bottom).toEqual(scrolled.bottom); // untouched
  });

  test("toBottom anchors the bottom region to EOF", () => {
    const s = normalize(g, state(5, at(3), at(10)));
    const s2 = toBottom(g, s);
    // bottom region is 4 rows: lines 26..29
    expect(s2.bottom).toEqual(at(26));
    expect(s2.bottomAtEnd).toBe(true);
    expect(s2.top).toEqual(at(3));
    // scrolling up clears it, toBottom restores it
    const up = scroll(g, s2, "bottom", -3);
    expect(up.bottomAtEnd).toBe(false);
    expect(toBottom(g, up).bottom).toEqual(at(26));
  });

  test("wrapped last line anchors by rows", () => {
    const wg = geomOf([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 4], 8);
    const s = normalize(wg, state(4, at(0), at(0)));
    const s2 = toBottom(wg, s);
    expect(s2.bottom).toEqual(at(11, 1)); // 3 rows: rows 1..3 of line 11
    expect(s2.bottomAtEnd).toBe(true);
  });

  test("0-row regions are no-op safe", () => {
    const s = normalize(g, state(0, at(0), at(20)));
    expect(toTop(g, s)).toEqual({ ...s, top: at(0) });
    const s2 = normalize(g, state(9, at(5), at(25)));
    const s3 = toBottom(g, s2);
    expect(s3.bottomAtEnd).toBe(true);
    expect(s3.top).toEqual(at(5));
  });
});

// ---- property sweep ----

describe("property: segments sum to N, never past EOF", () => {
  function* rng(seed: number) {
    let x = seed >>> 0 || 1;
    while (true) {
      x ^= x << 13; x >>>= 0;
      x ^= x >> 17;
      x ^= x << 5; x >>>= 0;
      yield x;
    }
  }

  test("random geometries and splits", () => {
    const rand = rng(0xBEEF);
    for (let t = 0; t < 300; t++) {
      const N = 3 + (rand.next().value % 13); // 3..15
      const L = 1 + (rand.next().value % 60);
      const heights = Array.from({ length: L }, () => 1 + (rand.next().value % 5));
      const g = geomOf(heights, N);
      if (!isPaged(g)) {
        const segs = layout(g, initialState(g));
        expect(segs.every((s) => s.kind === "rows")).toBe(true);
        continue;
      }
      for (let split = 0; split < N; split++) {
        const s = normalize(g, {
          split,
          top: at(rand.next().value % L, rand.next().value % 5),
          bottom: at(rand.next().value % L, rand.next().value % 5),
          bottomAtEnd: (rand.next().value & 1) === 0,
        });
        const segs = layout(g, s);
        expect(segRowsTotal(segs)).toBe(N);
        expect(segs.filter((x) => x.kind === "bar").length).toBe(1);
        for (const seg of segs) {
          if (seg.kind !== "rows") continue;
          const end = advance(g, at(seg.line, seg.row), seg.rows);
          expect(posCmp(end, lastPos(g))).toBeLessThanOrEqual(0);
          // the segment ends at a row boundary <= EOF: last shown pos
          const last = retreat(g, end, 1);
          expect(last.line).toBeLessThan(g.L);
        }
      }
    }
  });
});
