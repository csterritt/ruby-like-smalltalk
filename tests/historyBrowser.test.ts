import { expect, test } from "bun:test";
import {
  buildHistoryImport,
  defaultHistorySelections,
  historyImportSteps,
  rowsForHistoryTab,
  type StateHistory,
} from "../src/historyBrowser";

const history: StateHistory = {
  requires: [
    { version: 1, code: 'require "json"\n' },
    { version: 2, code: 'require "set"\nrequire "json"\n' },
  ],
  classes: [
    {
      name: "Foo",
      versions: [
        { version: 2, code: "class Foo\n  def b\n  end\nend" },
        { version: 1, code: "class Foo\nend" },
      ],
    },
  ],
  methods: [
    {
      name: "sq",
      versions: [
        { version: 1, code: "def sq(n) = n * n" },
        { version: 3, code: "def sq(n) = n * n + 2" },
        { version: 2, code: "def sq(n) = n * n + 1" },
      ],
    },
  ],
  warnings: [],
  hasHistory: true,
};

test("history rows group items and sort versions descending", () => {
  expect(rowsForHistoryTab(history, "requires").map((r) => [r.item, r.version.version])).toEqual([
    ["requires", 2],
    ["requires", 1],
  ]);
  expect(rowsForHistoryTab(history, "functions").map((r) => [r.item, r.version.version])).toEqual([
    ["sq", 3],
    ["sq", 2],
    ["sq", 1],
  ]);
});

test("default selections choose the highest version of every item", () => {
  expect(defaultHistorySelections(history)).toEqual({
    requires: { requires: 2 },
    functions: { sq: 3 },
    classes: { Foo: 2 },
  });
});

test("import payload honors explicit older selections", () => {
  const payload = buildHistoryImport(history, {
    requires: { requires: 1 },
    functions: { sq: 2 },
    classes: { Foo: 1 },
  });
  expect(payload.requires).toEqual({ version: 1, code: 'require "json"\n' });
  expect(payload.classes).toEqual([
    { name: "Foo", version: 1, code: "class Foo\nend" },
  ]);
  expect(payload.methods).toEqual([
    { name: "sq", version: 2, code: "def sq(n) = n * n + 1" },
  ]);
});

test("import steps run requires before classes before functions and skip blanks", () => {
  const payload = buildHistoryImport(history, defaultHistorySelections(history));
  expect(historyImportSteps(payload).map((s) => s.code)).toEqual([
    'require "set"',
    'require "json"',
    "class Foo\n  def b\n  end\nend",
    "def sq(n) = n * n + 2",
  ]);
});

test("selections are independent for multiple items in the same tab", () => {
  const multi: StateHistory = {
    ...history,
    methods: [
      history.methods[0],
      {
        name: "double",
        versions: [
          { version: 1, code: "def double(n) = n + n" },
          { version: 2, code: "def double(n) = 2 * n" },
        ],
      },
    ],
  };
  const payload = buildHistoryImport(multi, {
    requires: { requires: 2 },
    functions: { sq: 1, double: 2 },
    classes: { Foo: 2 },
  });
  expect(payload.methods).toEqual([
    { name: "double", version: 2, code: "def double(n) = 2 * n" },
    { name: "sq", version: 1, code: "def sq(n) = n * n" },
  ]);
});
