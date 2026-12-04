import { expect, test } from "bun:test";
import {
  isEndPlaceholder,
  lineNumberLabel,
  lineNumberWidth,
  realLineCount,
} from "../src/fileScan";

test("pending scans treat the scan frontier as the end", () => {
  const view = { lineCount: null, scannedLines: 42 };
  expect(realLineCount(view)).toBe(42);
  expect(isEndPlaceholder(view, 40)).toBe(false);
  expect(isEndPlaceholder(view, 41)).toBe(true);
});

test("pending end-placeholder line number is ellipsis", () => {
  const view = { lineCount: null, scannedLines: 42 };
  expect(lineNumberLabel(view, 0)).toBe("1");
  expect(lineNumberLabel(view, 40)).toBe("41");
  expect(lineNumberLabel(view, 41)).toBe("...");
});

test("final line count removes the placeholder", () => {
  const view = { lineCount: 42, scannedLines: 42 };
  expect(realLineCount(view)).toBe(42);
  expect(isEndPlaceholder(view, 41)).toBe(false);
  expect(lineNumberLabel(view, 41)).toBe("42");
});

test("line number gutter is wide enough for ellipsis while pending", () => {
  expect(lineNumberWidth({ lineCount: null, scannedLines: 0 })).toBe(3);
  expect(lineNumberWidth({ lineCount: null, scannedLines: 9999 })).toBe(4);
  expect(lineNumberWidth({ lineCount: 12000, scannedLines: 12000 })).toBe(5);
});
