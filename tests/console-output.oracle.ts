/**
 * # Console output is a stream, not a set of chunks
 *
 * This oracle owns the console's promise that Ruby output is assembled as a
 * stream: control sequences do not depend on where the process happened to
 * split a write, output coalesces by stream, and retained console content is
 * bounded. The checkpoints are the console items after generated output,
 * error, and input actions. The stream properties own
 * `src/console.ts#ConsoleModel.appendOutput`; the cap property owns
 * `src/console.ts#ConsoleModel.enforceCaps` and
 * `src/console.ts#ConsoleModel.pushItem`.
 *
 * ```ts
 * output('stdout', '\x1b[31mred\x1b[0m') // → stdout text 'red'
 * output('stdout', '\x1b[31') + output('stdout', 'mred\x1b[0m') // → stdout text 'red'
 * output('stdout', 'a') + output('stdout', 'b') // → one stdout item 'ab'
 * output('stdout', 'x'.repeat(2_500_000)) // → at most 2,000,000 retained characters
 * ```
 *
 * A Ruby process does not promise that a write boundary will fall before or
 * after an escape sequence. A color sequence can be split after `\x1b[31`,
 * and a hyperlink sequence can be split anywhere in its payload. The stream
 * model therefore concatenates each stream before deciding what is visible.
 * For stream merging, the model is simpler: group adjacent rounds of the same
 * stream and concatenate their normalized text. For the cap, the model is the
 * boundary itself: no checkpoint may retain more than 2,000,000 characters.
 *
 * The histories generate complete CSI and OSC atoms for the exact ANSI
 * model. The relational chunk law also admits malformed escape fragments:
 * their spelling is not part of the ANSI promise, but their visible result
 * still may not depend on where chunks split. Histories split those atoms at
 * generated positions, interleave stdout and stderr, and mix small output
 * with output, error, and input payloads around the 2 MB boundary. The
 * chunk-invariance driver runs the same coarse rounds through two console
 * models, one fed whole rounds and one fed the generated splits, and
 * compares the concatenated visible text of each stream. The other drivers
 * observe the public item list or its retained-character total after each
 * event; a production throw is an observation and violates the law whose
 * event was being consumed.
 *
 * Limits: output streams end with their ANSI and CRLF sequences complete;
 * the display timing of a trailing carriage return or an escape sequence
 * that never completes is outside these laws. The ANSI law covers the CSI
 * and OSC forms generated here, not every sequence in ECMA-48. Error-cap
 * trimming is constrained by its size, not by which part of an error is
 * retained.
 */
import fc from "fast-check";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import { ConsoleModel, initialState, type Backend, type Item, type RubyEvent } from "../src/console";

const CAP = 2_000_000;
const CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

const backend: Backend = {
  check: async () => true,
  eval: async () => 1,
  stdin: async () => {},
  interrupt: async () => "idle",
};

type Stream = "stdout" | "stderr";
type RoundSpec = { stream: Stream; atoms: string[]; cuts: number[] };
type OutputHistory = { rounds: RoundSpec[] };
type OutputRoundPlan = { stream: Stream; text: string; chunks: string[] };
type OutputPlan = { rounds: OutputRoundPlan[] };
type OutputItem = { kind: Stream; text: string };

const CSI_COLOR = "\x1b[31m";
const CSI_RESET = "\x1b[0m";
const OSC_LINK = "\x1b]8;;https://example.com\x07";
const OSC_CLOSE = "\x1b]8;;\x1b\\";

const ansiAtoms = [
  "a",
  "bc",
  "x\ny",
  "0",
  "before",
  "after",
  "red",
  "link",
  "\r\n",
  "\rx",
  CSI_COLOR,
  CSI_RESET,
  "\x1b[m",
  "\x1b[1;32m",
  "\x1b[?25l",
  "\x1b[0 q",
  "\x1b[/q",
  "\x1b[@",
  "\x1b[~",
  OSC_LINK,
  OSC_CLOSE,
  "\x1b]\x07",
  "\x1b]0;title\x07",
] as const;

// Chunk invariance is a relational law over output bytes, so its grammar also
// includes malformed escape input. The exact visible spelling of malformed
// input is not part of the ANSI law; only freedom from chunk dependence is.
const malformedEscapeAtoms = [
  "\x1bx",
  "\x1b[x",
  "\x1b[\n",
  "\x1b[1x",
  "\x1b[1 x",
  "\x1b[1\x1b[31m",
  "\x1b]abc\x1bXrest",
  "\x1b]abc\x1b[31mrest",
] as const;
const chunkAtoms = [...ansiAtoms, ...malformedEscapeAtoms] as const;

const plainAtoms = ["a", "bc", "x\ny", "0", "\r\n", "\rx"] as const;

function outputRoundWith(atoms: readonly string[]): fc.Arbitrary<RoundSpec> {
  return fc.record({
    stream: fc.constantFrom<Stream>("stdout", "stderr"),
    atoms: fc.array(fc.constantFrom(...atoms), { minLength: 1, maxLength: 5 }),
    cuts: fc.array(fc.integer({ min: 0, max: 200 }), { maxLength: 3 }),
  });
}

function outputHistoryWith(atoms: readonly string[]): fc.Arbitrary<OutputHistory> {
  return fc.record({
    rounds: fc.array(outputRoundWith(atoms), { minLength: 1, maxLength: 5 }),
  });
}

const chunkOutputHistory = outputHistoryWith(chunkAtoms);
const ansiOutputHistory = outputHistoryWith(ansiAtoms);

const plainRound: fc.Arbitrary<RoundSpec> = fc.record({
  stream: fc.constantFrom<Stream>("stdout", "stderr"),
  atoms: fc.array(fc.constantFrom(...plainAtoms), { minLength: 1, maxLength: 4 }),
  cuts: fc.array(fc.integer({ min: 0, max: 0 }), { maxLength: 0 }),
});

const plainOutputHistory: fc.Arbitrary<OutputHistory> = fc.record({
  rounds: fc.array(plainRound, { minLength: 1, maxLength: 7 }),
});

function chunksOf(text: string, cuts: number[]): string[] {
  const modulus = text.length + 1;
  const positions = [...new Set(cuts.map((cut) => (cut <= text.length ? cut : cut % modulus)))]
    .sort((a, b) => a - b);
  const chunks: string[] = [];
  let at = 0;
  for (const position of positions) {
    chunks.push(text.slice(at, position));
    at = position;
  }
  chunks.push(text.slice(at));
  return chunks;
}

function resolveOutput(history: OutputHistory): OutputPlan {
  return {
    rounds: history.rounds.map((round) => {
      const text = round.atoms.join("");
      return { stream: round.stream, text, chunks: chunksOf(text, round.cuts) };
    }),
  };
}

function makeConsole(): ConsoleModel {
  return new ConsoleModel(backend, initialState());
}

function errorData(error: unknown): { name: string; message: string } {
  if (error instanceof Error) return { name: error.name, message: error.message };
  return { name: "throw", message: String(error) };
}

function sendEvent(model: ConsoleModel, event: RubyEvent, observe: (checkpoint: string, value: unknown) => void): void {
  try {
    model.onEvent(event);
  } catch (error) {
    observe("production error", errorData(error));
  }
}

function productionError(trace: ReadonlyArray<Observation>, law: string): Verdict | null {
  const seen = trace.find((observation) => observation.checkpoint === "production error");
  if (!seen) return null;
  return violation("production error", "production threw while consuming a legal console event", law, {
    actual: seen.value,
    expected: "the event is consumed",
  });
}

function outputItems(model: ConsoleModel): OutputItem[] {
  return model.state.items
    .filter((item): item is Extract<Item, { kind: Stream }> => item.kind === "stdout" || item.kind === "stderr")
    .map((item) => ({ kind: item.kind, text: item.text }));
}

function streamText(model: ConsoleModel, stream: Stream): string {
  return outputItems(model)
    .filter((item) => item.kind === stream)
    .map((item) => item.text)
    .join("");
}

function stripReference(input: string): string {
  return input.replace(/\r\n/g, "\n").replace(OSC_RE, "").replace(CSI_RE, "");
}

function boundariesInside(text: string, chunks: string[], pattern: RegExp): boolean {
  const boundaries: number[] = [];
  let at = 0;
  for (const chunk of chunks.slice(0, -1)) {
    at += chunk.length;
    boundaries.push(at);
  }
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const start = match.index;
    const end = start + match[0].length;
    if (boundaries.some((boundary) => boundary > start && boundary < end)) return true;
  }
  return false;
}

const splitCsi = "a split inside a CSI sequence";
const splitOsc = "a split inside an OSC sequence";
const interleavedStreams = "interleaved stdout and stderr";
const adjacentSameStream = "adjacent rounds of one stream";

function outputReach(plan: OutputPlan): string[] {
  const streams = new Set(plan.rounds.map((round) => round.stream));
  const reached: string[] = [];
  if (plan.rounds.some((round) => boundariesInside(round.text, round.chunks, new RegExp(CSI_RE)))) reached.push(splitCsi);
  if (plan.rounds.some((round) => boundariesInside(round.text, round.chunks, new RegExp(OSC_RE)))) reached.push(splitOsc);
  if (streams.size > 1) reached.push(interleavedStreams);
  if (plan.rounds.some((round, index) => index > 0 && round.stream === plan.rounds[index - 1].stream)) reached.push(adjacentSameStream);
  return reached;
}

const splitCsiHistory: OutputHistory = {
  rounds: [{ stream: "stdout", atoms: ["before", CSI_COLOR, "red", CSI_RESET, "after"], cuts: [7] }],
};
const splitOscHistory: OutputHistory = {
  rounds: [{ stream: "stdout", atoms: ["before", OSC_LINK, "link", OSC_CLOSE, "after"], cuts: [8] }],
};

type StreamComparison = { whole: string; split: string };
type ChunkingObservation = { stdout: StreamComparison; stderr: StreamComparison };

function driveChunking(plan: OutputPlan, observe: (checkpoint: string, value: unknown) => void): void {
  const whole = makeConsole();
  const split = makeConsole();
  for (const round of plan.rounds) {
    sendEvent(whole, { type: "output", stream: round.stream, text: round.text }, observe);
    for (const chunk of round.chunks) {
      sendEvent(split, { type: "output", stream: round.stream, text: chunk }, observe);
    }
  }
  observe("stream text", {
    stdout: { whole: streamText(whole, "stdout"), split: streamText(split, "stdout") },
    stderr: { whole: streamText(whole, "stderr"), split: streamText(split, "stderr") },
  });
}

function checkChunking(_plan: OutputPlan, trace: ReadonlyArray<Observation>): Verdict {
  const seen = trace.find((observation) => observation.checkpoint === "stream text")?.value as ChunkingObservation | undefined;
  return (
    productionError(trace, "chunk invariance") ??
    differs("stdout stream text", "chunk invariance", seen?.stdout.split, seen?.stdout.whole) ??
    differs("stderr stream text", "chunk invariance", seen?.stderr.split, seen?.stderr.whole) ??
    pass
  );
}

oracleProperty<OutputHistory, { same: true }, OutputPlan>({
  id: "console-output.chunk-invariance",
  law: {
    statement: "For every output byte stream and every way of splitting it into output events, the visible text for each stream is the same.",
    authority: "Decision by Chris (local user; GitHub login unavailable), 2026-12-11: split ANSI escape sequences are a bug and chunk-invariance is a console output law; tests/console.test.ts C09 names output merging and ANSI stripping.",
    limits: "Histories end with complete ANSI and CRLF sequences; timing of incomplete trailing control input is not decided. Streams are a few hundred characters, far below the retention cap.",
  },
  histories: {
    arbitrary: chunkOutputHistory,
    runs: 100,
    fixedSeeds: [20261211],
    states: [splitCsi, splitOsc],
    measured: [interleavedStreams, adjacentSameStream],
    fixed: [
      { name: "probe CSI split", history: splitCsiHistory, enters: [splitCsi] },
      { name: "probe OSC split", history: splitOscHistory, enters: [splitOsc] },
    ],
    constructed: [
      {
        name: splitCsi,
        enters: [splitCsi],
        build: (_generated): OutputHistory => splitCsiHistory,
      },
      {
        name: splitOsc,
        enters: [splitOsc],
        build: (_generated): OutputHistory => splitOscHistory,
      },
    ],
  },
  resolve: resolveOutput,
  model: () => ({ same: true }),
  reached: (plan) => outputReach(plan),
  driver: driveChunking,
  check: checkChunking,
  calibrations: [
    {
      name: "split stdout text differs",
      law: "chunk invariance",
      history: { constructed: splitCsi },
      difference: "the observed value differs from the owed value",
      corrupt: (trace) => {
        const observation = trace.find((entry) => entry.checkpoint === "stream text");
        if (!observation) return undefined;
        const value = observation.value as ChunkingObservation;
        return [{
          checkpoint: observation.checkpoint,
          value: {
            ...value,
            stdout: { ...value.stdout, split: `${value.stdout.split}!` },
          },
        }];
      },
    },
  ],
  owns: ["src/console.ts#ConsoleModel.appendOutput"],
  work: { ratio: 1 },
});

function driveStripped(plan: OutputPlan, observe: (checkpoint: string, value: unknown) => void): void {
  const model = makeConsole();
  for (const round of plan.rounds) {
    sendEvent(model, { type: "output", stream: round.stream, text: round.text }, observe);
  }
  observe("visible streams", {
    stdout: streamText(model, "stdout"),
    stderr: streamText(model, "stderr"),
  });
}

function expectedStripped(plan: OutputPlan): { stdout: string; stderr: string } {
  return {
    stdout: stripReference(plan.rounds.filter((round) => round.stream === "stdout").map((round) => round.text).join("")),
    stderr: stripReference(plan.rounds.filter((round) => round.stream === "stderr").map((round) => round.text).join("")),
  };
}

function checkStripped(
  _plan: OutputPlan,
  trace: ReadonlyArray<Observation>,
  expected: { stdout: string; stderr: string },
): Verdict {
  const seen = trace.find((observation) => observation.checkpoint === "visible streams")?.value as { stdout: string; stderr: string } | undefined;
  return productionError(trace, "ANSI stripping") ?? differs("visible streams", "ANSI stripping", seen, expected) ?? pass;
}

const csiPresent = "a complete CSI sequence";
const oscPresent = "a complete OSC sequence";

oracleProperty<OutputHistory, { stdout: string; stderr: string }, OutputPlan>({
  id: "console-output.ansi-stripping",
  law: {
    statement: "For every output event containing complete CSI or OSC sequences, those sequences are not visible in the console items.",
    authority: "Decision by Chris (local user; GitHub login unavailable), 2026-12-11: ANSI stripping is a console output law; tests/console.test.ts C09 expects ANSI output to be stripped.",
    limits: "The reference covers the generated CSI and OSC forms, not every sequence in ECMA-48; streams are far below the retention cap.",
  },
  histories: {
    arbitrary: ansiOutputHistory,
    runs: 100,
    fixedSeeds: [20261211],
    states: [csiPresent, oscPresent],
    constructed: [
      {
        name: csiPresent,
        enters: [csiPresent],
        build: (_generated): OutputHistory => splitCsiHistory,
      },
      {
        name: oscPresent,
        enters: [oscPresent],
        build: (_generated): OutputHistory => splitOscHistory,
      },
    ],
  },
  resolve: resolveOutput,
  model: (plan) => expectedStripped(plan),
  reached: (plan) => [
    ...(plan.rounds.some((round) => new RegExp(CSI_RE).test(round.text)) ? [csiPresent] : []),
    ...(plan.rounds.some((round) => new RegExp(OSC_RE).test(round.text)) ? [oscPresent] : []),
  ],
  driver: driveStripped,
  check: checkStripped,
  calibrations: [
    {
      name: "a CSI sequence left visible",
      law: "ANSI stripping",
      history: { constructed: csiPresent },
      corrupt: (trace) => {
        const observation = trace.find((entry) => entry.checkpoint === "visible streams");
        if (!observation) return undefined;
        const value = observation.value as { stdout: string; stderr: string };
        return [{ checkpoint: observation.checkpoint, value: { ...value, stdout: `${CSI_COLOR}${value.stdout}` } }];
      },
    },
  ],
  owns: ["src/console.ts#ConsoleModel.appendOutput"],
});

function expectedMergedItems(plan: OutputPlan): OutputItem[] {
  const merged: OutputItem[] = [];
  for (const round of plan.rounds) {
    const text = round.text.replace(/\r\n/g, "\n");
    if (text === "") continue;
    const last = merged[merged.length - 1];
    if (last?.kind === round.stream) last.text += text;
    else merged.push({ kind: round.stream, text });
  }
  return merged;
}

function driveMerged(plan: OutputPlan, observe: (checkpoint: string, value: unknown) => void): void {
  const model = makeConsole();
  for (const round of plan.rounds) {
    sendEvent(model, { type: "output", stream: round.stream, text: round.text }, observe);
  }
  observe("items", outputItems(model));
}

function checkMerged(
  _plan: OutputPlan,
  trace: ReadonlyArray<Observation>,
  expected: OutputItem[],
): Verdict {
  const seen = trace.find((observation) => observation.checkpoint === "items")?.value;
  return productionError(trace, "stream merging") ?? differs("items", "stream merging", seen, expected) ?? pass;
}

const mergedSameStream = "same-stream rounds merged";
const splitAlternatingStreams = "alternating streams split items";
const normalizedCrlf = "CRLF normalized";

const alternatingHistory: OutputHistory = {
  rounds: [
    { stream: "stdout", atoms: ["a"], cuts: [] },
    { stream: "stderr", atoms: ["bc"], cuts: [] },
    { stream: "stdout", atoms: ["0"], cuts: [] },
  ],
};
const mergingHistory: OutputHistory = {
  rounds: [
    { stream: "stdout", atoms: ["a"], cuts: [] },
    { stream: "stdout", atoms: ["bc"], cuts: [] },
    { stream: "stderr", atoms: ["0"], cuts: [] },
  ],
};
const crlfHistory: OutputHistory = {
  rounds: [{ stream: "stdout", atoms: ["a", "\r\n", "bc"], cuts: [] }],
};

oracleProperty<OutputHistory, OutputItem[], OutputPlan>({
  id: "console-output.stream-merging",
  law: {
    statement: "For every sequence of output events, adjacent chunks of the same stream coalesce until output from the other stream intervenes.",
    authority: "Decision by Chris (local user; GitHub login unavailable), 2026-12-11: stream merging is a console output law; tests/console.test.ts C09 expects same-stream chunks to merge and different streams to split.",
    limits: "Plain visible output only; ANSI-carrying output is governed by the chunk-invariance and ANSI stripping laws. Streams are far below the retention cap.",
  },
  histories: {
    arbitrary: plainOutputHistory,
    runs: 100,
    fixedSeeds: [20261211],
    states: [mergedSameStream, splitAlternatingStreams, normalizedCrlf],
    fixed: [
      { name: "alternating streams", history: alternatingHistory, enters: [splitAlternatingStreams] },
      { name: "same stream merges", history: mergingHistory, enters: [mergedSameStream] },
    ],
    constructed: [
      {
        name: mergedSameStream,
        enters: [mergedSameStream],
        build: (_generated): OutputHistory => mergingHistory,
      },
      {
        name: splitAlternatingStreams,
        enters: [splitAlternatingStreams],
        build: (_generated): OutputHistory => alternatingHistory,
      },
      {
        name: normalizedCrlf,
        enters: [normalizedCrlf],
        build: (_generated): OutputHistory => crlfHistory,
      },
    ],
  },
  resolve: resolveOutput,
  model: (plan) => expectedMergedItems(plan),
  reached: (plan) => [
    ...(plan.rounds.some((round, index) => index > 0 && round.stream === plan.rounds[index - 1].stream) ? [mergedSameStream] : []),
    ...(plan.rounds.some((round, index) => index > 0 && round.stream !== plan.rounds[index - 1].stream) ? [splitAlternatingStreams] : []),
    ...(plan.rounds.some((round) => round.text.includes("\r\n")) ? [normalizedCrlf] : []),
  ],
  driver: driveMerged,
  check: checkMerged,
  calibrations: [
    {
      name: "same-stream items left split",
      law: "stream merging",
      history: { constructed: mergedSameStream },
      corrupt: (trace) => {
        const observation = trace.find((entry) => entry.checkpoint === "items");
        if (!observation) return undefined;
        const value = observation.value as OutputItem[];
        const first = value[0];
        if (!first || first.text.length < 2) return undefined;
        return [{
          checkpoint: observation.checkpoint,
          value: [
            { kind: first.kind, text: first.text.slice(0, 1) },
            { kind: first.kind, text: first.text.slice(1) },
            ...value.slice(1),
          ],
        }];
      },
    },
  ],
  owns: ["src/console.ts#ConsoleModel.appendOutput"],
});

type CapAction =
  | { type: "output"; stream: Stream; size: number }
  | { type: "error"; classSize: number; messageSize: number; backtraceSize: number }
  | { type: "input"; textSize: number };
type CapHistory = { actions: CapAction[] };

const smallSize = fc.integer({ min: 0, max: 200 });
const largeSize = fc.constantFrom(600_000, 900_000, 1_999_950, 2_000_000, 2_100_000, 2_500_000);
const capAction: fc.Arbitrary<CapAction> = fc.oneof(
  fc.record({
    type: fc.constant("output" as const),
    stream: fc.constantFrom<Stream>("stdout", "stderr"),
    size: fc.oneof({ weight: 20, arbitrary: smallSize }, { weight: 1, arbitrary: largeSize }),
  }),
  fc.record({
    type: fc.constant("error" as const),
    classSize: fc.oneof({ weight: 20, arbitrary: smallSize }, { weight: 1, arbitrary: largeSize }),
    messageSize: fc.oneof({ weight: 20, arbitrary: smallSize }, { weight: 1, arbitrary: largeSize }),
    backtraceSize: fc.oneof({ weight: 20, arbitrary: smallSize }, { weight: 1, arbitrary: largeSize }),
  }),
  fc.record({
    type: fc.constant("input" as const),
    textSize: fc.oneof({ weight: 20, arbitrary: smallSize }, { weight: 1, arbitrary: largeSize }),
  }),
);
const capHistory: fc.Arbitrary<CapHistory> = fc.record({
  actions: fc.array(capAction, { minLength: 1, maxLength: 4 }),
});

function itemChars(item: Item): number {
  switch (item.kind) {
    case "input":
      return item.prompt.length + item.text.length + (item.cancelled ? 2 : 0);
    case "error":
      return item.cls.length + item.message.length + item.backtrace.reduce((n, frame) => n + frame.length, 0);
    default:
      return item.text.length;
  }
}

function retainedChars(model: ConsoleModel): number {
  return model.state.items.reduce((total, item) => total + itemChars(item), 0);
}

async function driveCap(history: CapHistory, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
  const model = makeConsole();
  sendEvent(model, { type: "started", generation: 1, version: "ruby cap test" }, observe);
  for (const [index, action] of history.actions.entries()) {
    if (action.type === "output") {
      sendEvent(model, { type: "output", stream: action.stream, text: "x".repeat(action.size) }, observe);
    } else if (action.type === "error") {
      sendEvent(model, {
        type: "result",
        id: 1,
        status: "error",
        class: "E".repeat(action.classSize),
        message: "m".repeat(action.messageSize),
        backtrace: action.backtraceSize === 0 ? [] : ["b".repeat(action.backtraceSize)],
        syntax: false,
      }, observe);
    } else {
      model.state.line = "i".repeat(action.textSize);
      try {
        await model.enter();
      } catch (error) {
        observe("production error", errorData(error));
      }
      sendEvent(model, { type: "result", id: 1, status: "ok", value: "" }, observe);
    }
    observe(`total ${index}`, retainedChars(model));
  }
}

function checkCap(
  _history: CapHistory,
  trace: ReadonlyArray<Observation>,
  cap: number,
): Verdict {
  const error = productionError(trace, "2 MB item cap");
  if (error) return error;
  for (const observation of trace) {
    if (!observation.checkpoint.startsWith("total ")) continue;
    const total = observation.value as number;
    if (total > cap) {
      return violation(
        observation.checkpoint,
        `retained console content is ${total} characters, above the ${cap}-character budget`,
        "2 MB item cap",
        { actual: total, expected: `at most ${cap}` },
      );
    }
  }
  return pass;
}

const outputOverCap = "one output event over the cap";
const errorOverCap = "one error event over the cap";
const inputOverCap = "one input event over the cap";
const accumulatedOutputOverCap = "small output events accumulate over the cap";

const largeOutputHistory: CapHistory = { actions: [{ type: "output", stream: "stdout", size: 2_100_000 }] };
const largeErrorHistory: CapHistory = {
  actions: [{ type: "error", classSize: 900_000, messageSize: 900_000, backtraceSize: 900_000 }],
};
const largeInputHistory: CapHistory = { actions: [{ type: "input", textSize: 2_100_000 }] };
const accumulatedHistory: CapHistory = {
  actions: Array.from({ length: 4 }, () => ({ type: "output" as const, stream: "stdout" as const, size: 600_000 })),
};

function capReach(history: CapHistory): string[] {
  const reached: string[] = [];
  if (history.actions.some((action) => action.type === "output" && action.size > CAP)) reached.push(outputOverCap);
  if (history.actions.some((action) => action.type === "error" && action.classSize + action.messageSize + action.backtraceSize > CAP)) reached.push(errorOverCap);
  if (history.actions.some((action) => action.type === "input" && action.textSize > CAP)) reached.push(inputOverCap);
  const outputTotal = history.actions.reduce((total, action) => total + (action.type === "output" ? action.size : 0), 0);
  if (outputTotal > CAP && !reached.includes(outputOverCap)) reached.push(accumulatedOutputOverCap);
  return reached;
}

// Cap histories must allocate the real strings whose lengths they vary. Each
// constructed boundary keeps one fixed base; the generated campaign still
// varies combinations around and beyond the cap without multiplying megabyte
// copies by the default five bases.
oracleProperty<CapHistory, number>({
  id: "console-output.item-cap",
  law: {
    statement: "For every sequence of console actions that creates items, the retained item content never exceeds the console's 2,000,000-character budget.",
    authority: "Decision by Chris (local user; GitHub login unavailable), 2026-12-11: every kind of retained console item content, including input text and error class, message, and backtrace, counts toward the same 2 MB budget; src/console.ts names MAX_ITEM_CHARS and tests/console.test.ts C09 names the 2MB cap.",
    limits: "The law constrains the retained size only; which part of a large error is retained is not decided.",
  },
  histories: {
    arbitrary: capHistory,
    runs: 30,
    bases: 1,
    fixedSeeds: [20261211],
    states: [outputOverCap, errorOverCap, inputOverCap, accumulatedOutputOverCap],
    fixed: [
      { name: "probe large error", history: largeErrorHistory, enters: [errorOverCap] },
    ],
    constructed: [
      {
        name: outputOverCap,
        enters: [outputOverCap],
        build: (_generated): CapHistory => largeOutputHistory,
      },
      {
        name: errorOverCap,
        enters: [errorOverCap],
        build: (_generated): CapHistory => largeErrorHistory,
      },
      {
        name: inputOverCap,
        enters: [inputOverCap],
        build: (_generated): CapHistory => largeInputHistory,
      },
      {
        name: accumulatedOutputOverCap,
        enters: [accumulatedOutputOverCap],
        build: (_generated): CapHistory => accumulatedHistory,
      },
    ],
  },
  model: () => CAP,
  reached: (history) => capReach(history),
  driver: driveCap,
  check: checkCap,
  calibrations: [
    {
      name: "one character over budget",
      law: "2 MB item cap",
      history: { constructed: outputOverCap },
      difference: "above the 2000000-character budget",
      corrupt: (trace) => {
        const observation = trace.find((entry) => entry.checkpoint.startsWith("total "));
        if (!observation) return undefined;
        return [{ checkpoint: observation.checkpoint, value: CAP + 1 }];
      },
    },
  ],
  owns: ["src/console.ts#ConsoleModel.enforceCaps", "src/console.ts#ConsoleModel.pushItem"],
});
