import { expect, test } from "bun:test";
import { insertRubyNewline, reindentRubyClosingLine, rubyIndentAfter } from "../src/rubyIndent";

function next(lines: string[], current: string): string {
  return rubyIndentAfter(lines, current).nextIndent;
}

test("opens Ruby blocks with two spaces", () => {
  for (const line of [
    "def foo",
    "class Foo",
    "module M",
    "if x",
    "unless x",
    "while x",
    "until x",
    "for x in xs",
    "case x",
    "begin",
    "foo do",
    "foo do |x|",
    "foo {",
    "foo(",
    "[",
  ]) {
    expect(next([], line)).toBe("  ");
  }
});

test("nested blocks add one two-space level", () => {
  expect(next(["def foo"], "  if x")).toBe("    ");
  expect(next(["def foo", "  if x"], "    foo")).toBe("    ");
});

test("inline and modifier forms do not open a level", () => {
  for (const line of [
    "def foo; end",
    "def sq(n) = n * n",
    "if x then foo end",
    "foo if bar",
    "foo unless bar",
    "foo while bar",
    "foo until bar",
    "foo { bar }",
  ]) {
    expect(next([], line)).toBe("");
  }
});

test("setter and operator method definitions open a level", () => {
  expect(next([], "def foo=(x)")).toBe("  ");
  expect(next([], "def ==(other)")).toBe("  ");
});

test("while and for do not count their do twice", () => {
  expect(next([], "while x do")).toBe("  ");
  expect(next([], "for x in xs do")).toBe("  ");
});

test("closing lines dedent themselves and the following line", () => {
  expect(rubyIndentAfter(["def foo"], "  end")).toEqual({
    currentIndent: "",
    nextIndent: "",
  });
  expect(rubyIndentAfter(["def foo", "  if x"], "    end")).toEqual({
    currentIndent: "  ",
    nextIndent: "  ",
  });
});

test("branch keywords dedent themselves and indent their bodies", () => {
  for (const line of ["else", "elsif y", "when 1", "in 1", "rescue", "ensure"]) {
    expect(rubyIndentAfter(["if x"], `  ${line}`)).toEqual({
      currentIndent: "",
      nextIndent: "  ",
    });
  }
});

test("bracket closers dedent themselves", () => {
  expect(rubyIndentAfter(["foo("], "  )")).toEqual({
    currentIndent: "",
    nextIndent: "",
  });
});

test("keywords in strings, symbols, labels, and comments do not open blocks", () => {
  for (const line of [
    '"if x"',
    "'def foo'",
    "# if x",
    ":if",
    "{ if: 1 }",
    "obj.if",
  ]) {
    expect(next([], line)).toBe("");
  }
});

test("trailing operators and commas continue with one extra level", () => {
  expect(next([], "x =")).toBe("  ");
  expect(next([], "x +")).toBe("  ");
  expect(next([], "foo,")).toBe("  ");
  expect(next(["def foo"], "  x =")).toBe("    ");
  expect(next([], "foo do |x|")).toBe("  ");
});

test("commas inside open brackets keep the bracket indentation", () => {
  expect(next(["foo = ["], "  1,")).toBe("  ");
  expect(next(["foo("], "  1,")).toBe("  ");
});

test("end after dot is a method call, not a closer", () => {
  expect(next([], "obj.end")).toBe("");
});

test("insertRubyNewline inserts two-space indentation and places the caret after it", () => {
  const r = insertRubyNewline("def foo", 7, 7);
  expect(r).toEqual({ text: "def foo\n  ", caret: 10 });
});

test("insertRubyNewline dedents a closing line before inserting the next line", () => {
  const src = "def foo\n  end";
  const r = insertRubyNewline(src, src.length, src.length);
  expect(r).toEqual({ text: "def foo\nend\n", caret: 12 });
});

test("insertRubyNewline keeps following text after the inserted line", () => {
  const src = "if x\nfoo";
  const r = insertRubyNewline(src, 4, 4);
  expect(r.text).toBe("if x\n  \nfoo");
  expect(r.caret).toBe(7);
});

test("reindentRubyClosingLine dedents end as it is typed", () => {
  const src = "def foo\n  end";
  expect(reindentRubyClosingLine(src, src.length)).toEqual({
    text: "def foo\nend",
    caret: 11,
  });
});

test("reindentRubyClosingLine waits for a word boundary after branch keywords", () => {
  expect(reindentRubyClosingLine("case x\n  in", 11)).toBeNull();
  expect(reindentRubyClosingLine("case x\n  in ", 12)).toEqual({
    text: "case x\nin ",
    caret: 10,
  });
  expect(reindentRubyClosingLine("if x\n  input", 12)).toBeNull();
});
