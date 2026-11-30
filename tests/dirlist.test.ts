import { expect, test } from "bun:test";
import {
  compareEntries,
  displayName,
  flattenTree,
  formatMtime,
  formatSize,
  sortTree,
  type DirEntry,
  type TreeEntry,
} from "../src/dirlist";

function entry(name: string, over: Partial<DirEntry> = {}): DirEntry {
  return {
    name,
    path: `/d/${name}`,
    isDir: false,
    isLink: false,
    permissions: "-rw-r--r--",
    size: 0,
    owner: "u",
    mtimeMs: 0,
    ...over,
  };
}

test("compareEntries puts .. first then alphabetical", () => {
  const list = [entry("b"), entry("a"), entry(".."), entry("c")];
  list.sort(compareEntries);
  expect(list.map((e) => e.name)).toEqual(["..", "a", "b", "c"]);
});

test("displayName marks dirs and symlink targets", () => {
  expect(displayName(entry("f"))).toBe("f");
  expect(displayName(entry("d", { isDir: true }))).toBe("d/");
  expect(
    displayName(entry("l", { isLink: true, linkTarget: "/t" }))
  ).toBe("l -> /t");
});

test("formatSize uses decimal units with a blank unit for small sizes", () => {
  expect(formatSize(0)).toBe("0 ");
  expect(formatSize(999)).toBe("999 ");
  expect(formatSize(1000)).toBe("1K");
  expect(formatSize(999999)).toBe("999K");
  expect(formatSize(1000000)).toBe("1M");
  expect(formatSize(999999999)).toBe("999M");
  expect(formatSize(1000000000)).toBe("1G");
  expect(formatSize(2500)).toBe("2K");
});

test("flattenTree yields depth-first rows with two-level indent", () => {
  const tree: TreeEntry[] = [
    { ...entry("z"), children: undefined },
    {
      ...entry("a", { isDir: true }),
      children: [
        {
          ...entry("sub", { isDir: true }),
          children: [entry("leaf")],
        },
        entry("file"),
      ],
    },
  ];
  const rows = flattenTree(tree);
  expect(rows.map((r) => [r.kind, r.kind === "entry" ? r.entry.name : "", r.depth])).toEqual([
    ["entry", "z", 0],
    ["entry", "a", 0],
    ["entry", "sub", 1],
    ["entry", "leaf", 2],
    ["entry", "file", 1],
  ]);
});

test("flattenTree emits notices for hidden children", () => {
  const tree: TreeEntry[] = [
    {
      ...entry("big", { isDir: true }),
      children: [entry("a"), entry("b")],
      hiddenChildren: 3,
    },
    {
      ...entry("deep", { isDir: true }),
      hiddenChildren: 1,
    },
  ];
  const rows = flattenTree(tree, 7);
  expect(rows.map((r) => [r.kind, r.kind === "entry" ? r.entry.name : r.text, r.depth])).toEqual([
    ["entry", "big", 0],
    ["entry", "a", 1],
    ["entry", "b", 1],
    ["notice", "(3 more entries not displayed)", 1],
    ["entry", "deep", 0],
    ["notice", "(1 more entry not displayed)", 1],
    ["notice", "(7 more entries not displayed)", 0],
  ]);
});

test("sortTree sorts each level independently", () => {
  const tree: TreeEntry[] = [
    {
      ...entry("b", { isDir: true }),
      children: [entry("y"), entry("x")],
    },
    entry("a"),
  ];
  sortTree(tree);
  expect(tree.map((e) => e.name)).toEqual(["a", "b"]);
  const b = tree.find((e) => e.name === "b")!;
  expect(b.children!.map((e) => e.name)).toEqual(["x", "y"]);
});

test("formatMtime uses time for recent, year for old files", () => {
  const now = new Date(2026, 10, 29, 12, 0).getTime();
  const recent = new Date(2026, 10, 25, 8, 5).getTime();
  expect(formatMtime(recent, now)).toBe("Nov 25 08:05");
  const old = new Date(2020, 0, 3).getTime();
  expect(formatMtime(old, now)).toBe("Jan  3  2020");
  const future = new Date(2030, 5, 1).getTime();
  expect(formatMtime(future, now)).toBe("Jun  1  2030");
});
