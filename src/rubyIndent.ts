export const RUBY_INDENT_UNIT = "  ";

type TokenKind = "word" | "literal" | "open" | "close" | "operator" | "dot" | "semi";

interface Token {
  kind: TokenKind;
  value: string;
  afterDot?: boolean;
}

interface QuoteState {
  close: string;
  open?: string;
  depth: number;
  escaped: boolean;
}

interface HeredocState {
  term: string;
  indented: boolean;
}

interface LexState {
  quote: QuoteState | null;
  heredocs: HeredocState[];
  blockComment: boolean;
}

interface Nest {
  depth: number;
  brackets: number;
}

export interface RubyIndent {
  currentIndent?: string;
  nextIndent: string;
}

const closeFor: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const conditionalKeywords = new Set(["if", "unless", "while", "until"]);
const alwaysOpenKeywords = new Set(["def", "class", "module", "begin", "case", "for"]);
const midKeywords = new Set(["else", "elsif", "when", "in", "rescue", "ensure"]);
const expressionKeywords = new Set([
  "and", "begin", "case", "do", "else", "elsif", "ensure", "if", "in", "not", "or",
  "rescue", "return", "then", "unless", "until", "when", "while", "yield",
]);
const operatorChars = "=+-*/%<>!&|^~,\\";

function lexState(): LexState {
  return { quote: null, heredocs: [], blockComment: false };
}

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}

function regexAllowed(tokens: Token[]): boolean {
  const prev = tokens[tokens.length - 1];
  if (!prev) return true;
  if (prev.kind === "open" || prev.kind === "operator" || prev.kind === "semi" || prev.kind === "dot") return true;
  return prev.kind === "word" && !prev.afterDot && expressionKeywords.has(prev.value);
}

function scanLine(line: string, state: LexState): Token[] {
  const tokens: Token[] = [];
  if (state.blockComment) {
    if (/^=end\b/.test(line)) state.blockComment = false;
    return tokens;
  }
  if (state.heredocs.length > 0) {
    const h = state.heredocs[0];
    if ((h.indented ? line.trim() : line) === h.term) state.heredocs.shift();
    return tokens;
  }

  const consumeQuote = () => {
    const q = state.quote;
    if (!q) return;
    while (i < line.length) {
      const ch = line[i++];
      if (q.escaped) {
        q.escaped = false;
        continue;
      }
      if (ch === "\\") {
        q.escaped = true;
        continue;
      }
      if (q.open && ch === q.open) {
        q.depth++;
        continue;
      }
      if (ch === q.close) {
        if (q.open && q.depth > 1) q.depth--;
        else state.quote = null;
        break;
      }
    }
  };

  let i = 0;
  while (i < line.length) {
    if (state.quote) {
      consumeQuote();
      continue;
    }
    if (i === 0 && /^=begin\b/.test(line)) {
      state.blockComment = true;
      break;
    }
    const ch = line[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "#") break;
    if (ch === "'" || ch === '"' || ch === "`") {
      i++;
      state.quote = { close: ch, depth: 1, escaped: false };
      consumeQuote();
      continue;
    }
    if (ch === "<") {
      const h = line.slice(i).match(/^<<([-~]?)(['"`]?)([A-Za-z_]\w*)\2/);
      if (h) {
        state.heredocs.push({ term: h[3], indented: h[1] !== "" });
        i += h[0].length;
        continue;
      }
    }
    if (ch === "%") {
      const p = line.slice(i).match(/^%([qQwWiIsr]?)([^\w\s=])/);
      if (p) {
        const open = p[2];
        const close = closeFor[open] ?? open;
        i += p[0].length;
        state.quote = {
          close,
          open: close === open ? undefined : open,
          depth: 1,
          escaped: false,
        };
        consumeQuote();
        continue;
      }
    }
    if (ch === "/" && regexAllowed(tokens)) {
      i++;
      state.quote = { close: "/", depth: 1, escaped: false };
      consumeQuote();
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < line.length && /[A-Za-z0-9_.]/.test(line[i])) i++;
      tokens.push({ kind: "literal", value: "0" });
      continue;
    }
    if (ch === "@" || ch === "$" || /[A-Za-z_]/.test(ch)) {
      const start = i;
      if (ch === "@") {
        i++;
        if (line[i] === "@") i++;
      } else if (ch === "$") {
        i++;
      }
      if (/[A-Za-z_]/.test(line[i] ?? "")) {
        i++;
        while (i < line.length && isWordChar(line[i])) i++;
        if (line[i] === "?" || line[i] === "!") i++;
      }
      const value = line.slice(start, i);
      const afterDot = tokens[tokens.length - 1]?.kind === "dot";
      if (line[i] === ":" && line[i + 1] !== ":") {
        i++;
        tokens.push({ kind: "literal", value, afterDot });
      } else {
        tokens.push({ kind: "word", value, afterDot });
      }
      continue;
    }
    if (ch === ":") {
      if (line[i + 1] === "'" || line[i + 1] === '"' || line[i + 1] === "`") {
        const close = line[i + 1];
        i += 2;
        state.quote = { close, depth: 1, escaped: false };
        consumeQuote();
        tokens.push({ kind: "literal", value: ":" });
        continue;
      }
      if (/[A-Za-z_]/.test(line[i + 1] ?? "")) {
        i += 2;
        while (i < line.length && isWordChar(line[i])) i++;
        if (line[i] === "?" || line[i] === "!" || line[i] === "=") i++;
        tokens.push({ kind: "literal", value: ":" });
        continue;
      }
      tokens.push({ kind: "operator", value: ch });
      i++;
      continue;
    }
    if (ch === "?" && line[i + 1] && !/\s/.test(line[i + 1])) {
      i += line[i + 1] === "\\" ? 3 : 2;
      tokens.push({ kind: "literal", value: "?" });
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      tokens.push({ kind: "open", value: ch });
      i++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      tokens.push({ kind: "close", value: ch });
      i++;
      continue;
    }
    if (ch === ";") {
      tokens.push({ kind: "semi", value: ch });
      i++;
      continue;
    }
    if (ch === ".") {
      if (line[i + 1] === ".") {
        tokens.push({ kind: "operator", value: line[i + 2] === "." ? "..." : ".." });
        i += line[i + 2] === "." ? 3 : 2;
      } else {
        tokens.push({ kind: "dot", value: ch });
        i++;
      }
      continue;
    }
    if (operatorChars.includes(ch)) {
      const start = i;
      while (i < line.length && operatorChars.includes(line[i])) i++;
      tokens.push({ kind: "operator", value: line.slice(start, i) });
      continue;
    }
    i++;
  }
  return tokens;
}

function openingConditional(tokens: Token[], index: number): boolean {
  const prev = tokens[index - 1];
  if (!prev) return true;
  if (prev.kind === "open" || prev.kind === "operator" || prev.kind === "semi" || prev.kind === "dot") return true;
  return prev.kind === "word" && !prev.afterDot && ["then", "else", "elsif", "when", "rescue", "ensure"].includes(prev.value);
}

function endlessDef(tokens: Token[], index: number): boolean {
  let j = index + 1;
  if (tokens[j]?.value === "self" && tokens[j + 1]?.kind === "dot") j += 2;
  if (!tokens[j] || (tokens[j].kind !== "word" && tokens[j].kind !== "literal" && tokens[j].kind !== "operator")) return false;
  j++;
  if (tokens[j]?.kind === "open" && tokens[j].value === "(") {
    let depth = 0;
    while (j < tokens.length) {
      if (tokens[j].kind === "open") depth++;
      if (tokens[j].kind === "close") {
        depth--;
        if (depth === 0) {
          j++;
          break;
        }
      }
      j++;
    }
  }
  return tokens[j]?.kind === "operator" && tokens[j].value === "=" && tokens[j + 1]?.kind !== "open";
}

function applyTokens(start: Nest, tokens: Token[]): Nest {
  let { depth, brackets } = start;
  let suppressDo = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "open") {
      depth++;
      brackets++;
      continue;
    }
    if (t.kind === "close") {
      depth = Math.max(0, depth - 1);
      brackets = Math.max(0, brackets - 1);
      continue;
    }
    if (t.kind !== "word" || t.afterDot) continue;
    if (t.value === "end") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (t.value === "do") {
      if (suppressDo) suppressDo = false;
      else depth++;
      continue;
    }
    let opens = alwaysOpenKeywords.has(t.value);
    if (conditionalKeywords.has(t.value)) opens = openingConditional(tokens, i);
    if (t.value === "def" && endlessDef(tokens, i)) opens = false;
    if (!opens) continue;
    depth++;
    if (t.value === "while" || t.value === "until" || t.value === "for") suppressDo = true;
  }
  return { depth, brackets };
}

function leadingIndent(line: string): string {
  return line.match(/^[ \t]*/)?.[0] ?? "";
}

function indent(level: number): string {
  return RUBY_INDENT_UNIT.repeat(Math.max(0, level));
}

function dedentToken(t: Token | undefined): boolean {
  if (!t) return false;
  if (t.kind === "close") return true;
  return t.kind === "word" && !t.afterDot && (t.value === "end" || midKeywords.has(t.value));
}

function continued(tokens: Token[], brackets: number): boolean {
  const last = tokens[tokens.length - 1];
  if (!last) return false;
  if (last.kind === "dot") return true;
  if (last.kind === "word") return ["and", "or", "not"].includes(last.value);
  if (last.kind !== "operator") return false;
  if (last.value === ",") return brackets === 0;
  return last.value !== "|";
}

function inLiteral(state: LexState): boolean {
  return state.quote !== null || state.heredocs.length > 0 || state.blockComment;
}

export interface RubyNewlineInsert {
  text: string;
  caret: number;
}

export function rubyIndentAfter(previousLines: string[], currentLine: string): RubyIndent {
  const state = lexState();
  let nest: Nest = { depth: 0, brackets: 0 };
  for (const line of previousLines) {
    nest = applyTokens(nest, scanLine(line, state));
  }
  const startDepth = nest.depth;
  const tokens = scanLine(currentLine, state);
  if (inLiteral(state)) {
    return { nextIndent: leadingIndent(currentLine) };
  }
  const first = tokens[0];
  const currentLevel = Math.max(0, startDepth - (dedentToken(first) ? 1 : 0));
  const endNest = applyTokens(nest, tokens);
  let nextLevel = endNest.depth;
  if (continued(tokens, endNest.brackets)) nextLevel++;
  const currentIndent = dedentToken(first) ? indent(currentLevel) : undefined;
  return {
    currentIndent: currentIndent === leadingIndent(currentLine) ? undefined : currentIndent,
    nextIndent: indent(nextLevel),
  };
}

function electricClosingLine(line: string): boolean {
  return (
    /^[ \t]*(?:end|else|rescue|ensure|[)\]}])[ \t]*$/.test(line) ||
    /^[ \t]*(?:elsif|when|in)[ \t]+$/.test(line)
  );
}

export function reindentRubyClosingLine(text: string, caret: number): RubyNewlineInsert | null {
  if (caret < text.length && text[caret] !== "\n") return null;
  const before = text.slice(0, caret);
  const lineStart = before.lastIndexOf("\n") + 1;
  const currentLine = before.slice(lineStart);
  if (!electricClosingLine(currentLine)) return null;
  const previousLines = lineStart === 0 ? [] : before.slice(0, lineStart - 1).split("\n");
  const indents = rubyIndentAfter(previousLines, currentLine);
  if (indents.currentIndent === undefined) return null;
  const oldIndent = leadingIndent(currentLine);
  const newBefore =
    before.slice(0, lineStart) +
    indents.currentIndent +
    currentLine.slice(oldIndent.length);
  return {
    text: newBefore + text.slice(caret),
    caret: caret - (oldIndent.length - indents.currentIndent.length),
  };
}

export function insertRubyNewline(text: string, start: number, end: number): RubyNewlineInsert {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const lineStart = before.lastIndexOf("\n") + 1;
  const previousLines = lineStart === 0 ? [] : before.slice(0, lineStart - 1).split("\n");
  const currentLine = before.slice(lineStart);
  const indents = rubyIndentAfter(previousLines, currentLine);
  let newBefore = before;
  if (indents.currentIndent !== undefined && (after === "" || after.startsWith("\n"))) {
    newBefore =
      before.slice(0, lineStart) +
      indents.currentIndent +
      currentLine.replace(/^[ \t]+/, "");
  }
  const insertion = "\n" + indents.nextIndent;
  return {
    text: newBefore + insertion + after,
    caret: newBefore.length + insertion.length,
  };
}
