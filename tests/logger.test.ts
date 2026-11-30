import { describe, expect, test } from "bun:test";
import {
  lastLine,
  LoggerModel,
  LOGGER_MAX_LINES,
  type LoggerEntry,
} from "../src/logger";

function lines(n: number, from = 1): string[] {
  return Array.from({ length: n }, (_, i) => `line ${from + i}`);
}

describe("LoggerModel", () => {
  test("open adds once; re-open keeps lines", () => {
    const m = new LoggerModel();
    const e = m.open(":a");
    expect(m.entries.length).toBe(1);
    expect(e.tag).toBe(":a");
    expect(e.lines).toEqual([]);
    m.log(":a", ["x"]);
    const again = m.open(":a");
    expect(m.entries.length).toBe(1);
    expect(again).toBe(e);
    expect(again.lines).toEqual(["x"]);
  });

  test("log on unknown tag returns false and stores nothing", () => {
    const m = new LoggerModel();
    expect(m.log(":nope", ["x"])).toBe(false);
    expect(m.entries.length).toBe(0);
  });

  test("250 lines across calls keep last 200; lastLine follows newest", () => {
    const m = new LoggerModel();
    const e = m.open(":a");
    expect(m.log(":a", lines(250))).toBe(true);
    expect(e.lines.length).toBe(LOGGER_MAX_LINES);
    expect(e.lines[0]).toBe("line 51");
    expect(lastLine(e)).toBe("line 250");
  });

  test("a single log call with 300 lines is trimmed", () => {
    const m = new LoggerModel();
    const e = m.open(":a");
    m.log(":a", lines(300));
    expect(e.lines.length).toBe(LOGGER_MAX_LINES);
    expect(e.lines[0]).toBe("line 101");
    expect(lastLine(e)).toBe("line 300");
  });

  test("remove then log drops lines", () => {
    const m = new LoggerModel();
    m.open(":a");
    m.log(":a", ["keep"]);
    expect(m.remove(":a")).toBe(true);
    expect(m.log(":a", ["gone"])).toBe(false);
    expect(m.get(":a")).toBeUndefined();
  });

  test("remove then open starts fresh; old lines gone; new lines kept", () => {
    const m = new LoggerModel();
    m.open(":a");
    m.log(":a", ["old"]);
    m.remove(":a");
    const e = m.open(":a");
    expect(e.lines).toEqual([]);
    m.log(":a", ["new"]);
    expect(e.lines).toEqual(["new"]);
  });

  test("entry order is creation order; re-added goes to the end", () => {
    const m = new LoggerModel();
    m.open(":a");
    m.open(":b");
    m.open(":c");
    expect(m.entries.map((e: LoggerEntry) => e.tag)).toEqual([":a", ":b", ":c"]);
    m.remove(":a");
    m.open(":a");
    expect(m.entries.map((e: LoggerEntry) => e.tag)).toEqual([":b", ":c", ":a"]);
  });

  test("clear empties lines, keeps entry and order; log appends after", () => {
    const m = new LoggerModel();
    m.open(":a");
    m.open(":b");
    m.log(":a", ["x", "y"]);
    m.log(":b", ["keep"]);
    const e = m.get(":a")!;
    expect(m.clear(":a")).toBe(true);
    expect(e.lines).toEqual([]);
    expect(lastLine(e)).toBe("");
    expect(m.entries.map((en: LoggerEntry) => en.tag)).toEqual([":a", ":b"]);
    m.log(":a", ["after"]);
    expect(e.lines).toEqual(["after"]);
    expect(lastLine(e)).toBe("after");
  });

  test("clear returns false on unknown or removed tag", () => {
    const m = new LoggerModel();
    expect(m.clear(":nope")).toBe(false);
    m.open(":a");
    m.remove(":a");
    expect(m.clear(":a")).toBe(false);
  });

  test("lastLine is empty when there are no lines", () => {
    const m = new LoggerModel();
    expect(lastLine(m.open(":a"))).toBe("");
  });
});
