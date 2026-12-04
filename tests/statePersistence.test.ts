import { expect, test } from "bun:test";
import { emptyPanes, type PaneEntry, type Panes } from "../src/snapshot";
import { ConsoleModel, initialState } from "../src/console";
import {
  mergePersistedState,
  StatePersistence,
  stateFingerprint,
  stateUpdateFromPanes,
  type StoredState,
} from "../src/statePersistence";

function stored(part: Partial<StoredState>): StoredState {
  return { requires: [], classes: [], methods: [], warnings: [], ...part };
}

test("restored classes, functions, and requires are stale with editable code", () => {
  const merged = mergePersistedState(
    emptyPanes(),
    stored({
      requires: ['require "json"'],
      classes: [{ name: "Foo", code: "class Foo\nend" }],
      methods: [{ name: "sq", code: "def sq(n) = n * n" }],
    }),
  );

  expect(merged.requires).toEqual([
    {
      name: 'require "json"',
      text: 'require "json"',
      code: 'require "json"',
      stale: true,
    },
  ]);
  expect(merged.classes).toEqual([
    { name: "Foo", text: "class Foo\nend", code: "class Foo\nend", stale: true },
  ]);
  expect(merged.methods).toEqual([
    { name: "sq", text: "def sq(n) = n * n", code: "def sq(n) = n * n", stale: true },
  ]);
  expect(merged.vars).toEqual([]);
});

test("restore merge keeps existing live entries when names collide", () => {
  const live: PaneEntry = {
    name: "Foo",
    text: "class Foo\n  def live\n  end\nend",
    code: "class Foo\n  def live\n  end\nend",
    stale: false,
  };
  const panes: Panes = { ...emptyPanes(), classes: [live] };
  const merged = mergePersistedState(
    panes,
    stored({ classes: [{ name: "Foo", code: "class Foo\nend" }] }),
  );
  expect(merged.classes).toEqual([live]);
});

test("save snapshot ignores stale flags and entries without recorded source", () => {
  const panes: Panes = {
    requires: [
      { name: 'require "json"', text: 'require "json"', code: 'require "json"', stale: true },
    ],
    vars: [],
    classes: [
      { name: "Foo", text: "class Foo\nend", code: "class Foo\nend", stale: true },
      { name: "Fallback", text: "class Fallback", stale: false },
    ],
    methods: [
      { name: "sq", text: "def sq(n) = n * n", code: "def sq(n) = n * n", stale: false },
      { name: "broken", text: "def broken", stale: false },
    ],
  };
  const update = stateUpdateFromPanes(panes);
  expect(update).toEqual({
    requires: ['require "json"'],
    classes: [{ name: "Foo", code: "class Foo\nend" }],
    methods: [{ name: "sq", code: "def sq(n) = n * n" }],
    deletedClasses: [],
    deletedMethods: [],
  });

  const revived: Panes = {
    ...panes,
    classes: panes.classes.map((entry) => ({ ...entry, stale: false })),
  };
  expect(stateFingerprint(stateUpdateFromPanes(revived))).toBe(
    stateFingerprint(update),
  );
});

test("save fingerprint changes for edited code and require removal", () => {
  const base: Panes = {
    ...emptyPanes(),
    requires: [
      { name: 'require "json"', text: 'require "json"', code: 'require "json"', stale: false },
      { name: 'require "set"', text: 'require "set"', code: 'require "set"', stale: false },
    ],
    methods: [
      { name: "sq", text: "def sq(n) = n * n", code: "def sq(n) = n * n", stale: false },
    ],
  };
  const before = stateFingerprint(stateUpdateFromPanes(base));

  const edited: Panes = {
    ...base,
    methods: [
      { name: "sq", text: "def sq(n) = n * n + 1", code: "def sq(n) = n * n + 1", stale: false },
    ],
  };
  expect(stateFingerprint(stateUpdateFromPanes(edited))).not.toBe(before);

  const removedRequire: Panes = { ...base, requires: base.requires.slice(1) };
  const update = stateUpdateFromPanes(removedRequire);
  expect(update.requires).toEqual(['require "set"']);
  expect(stateFingerprint(update)).not.toBe(before);
});

function panesWithMethod(code: string, stale = false): Panes {
  return {
    ...emptyPanes(),
    methods: [{ name: "sq", text: code, code, stale }],
  };
}

test("StatePersistence saves every distinct rapid update in order", async () => {
  const saved: string[] = [];
  const persistence = new StatePersistence(
    async (update) => {
      saved.push(update.methods[0]?.code ?? "");
      return { added: [], warnings: [] };
    },
    () => {},
  );

  persistence.observe(panesWithMethod("def sq(n) = n * n"));
  persistence.observe(panesWithMethod("def sq(n) = n * n + 1"));
  persistence.observe(panesWithMethod("def sq(n) = n * n + 2"));
  await persistence.flush();

  expect(saved).toEqual([
    "def sq(n) = n * n",
    "def sq(n) = n * n + 1",
    "def sq(n) = n * n + 2",
  ]);
});

test("StatePersistence ignores unchanged content when only stale flags change", async () => {
  let saves = 0;
  const persistence = new StatePersistence(
    async () => {
      saves++;
      return { added: [], warnings: [] };
    },
    () => {},
  );

  persistence.observe(panesWithMethod("def sq(n) = n * n", true));
  await persistence.flush();
  persistence.observe(panesWithMethod("def sq(n) = n * n", false));
  await persistence.flush();

  expect(saves).toBe(1);
});

test("StatePersistence reports a failed save and still drains later updates", async () => {
  const notices: string[] = [];
  const saved: string[] = [];
  let calls = 0;
  const persistence = new StatePersistence(
    async (update) => {
      calls++;
      if (calls === 1) throw new Error("disk busy");
      saved.push(update.methods[0]?.code ?? "");
      return { added: [], warnings: [] };
    },
    (text) => notices.push(text),
  );

  persistence.observe(panesWithMethod("def sq(n) = n * n"));
  persistence.observe(panesWithMethod("def sq(n) = n * n + 1"));
  await persistence.flush();

  expect(saved).toEqual(["def sq(n) = n * n + 1"]);
  expect(notices).toEqual(["Could not save workspace state: Error: disk busy"]);
});

test("StatePersistence reports archive warnings returned by the backend", async () => {
  const notices: string[] = [];
  const persistence = new StatePersistence(
    async () => ({ added: [], warnings: ["first problem", "second problem"] }),
    (text) => notices.push(text),
  );

  persistence.observe(panesWithMethod("def sq(n) = n * n"));
  await persistence.flush();

  expect(notices).toEqual(["State archive warning: first problem (+1 more)"]);
});

test("Ruby snapshot entries become exactly the backend save update", async () => {
  const merged = mergePersistedState(emptyPanes(), stored({}));
  const withSnapshot = {
    ...merged,
    requires: [
      { name: 'require "json"', text: 'require "json"', code: 'require "json"', stale: false },
    ],
    classes: [
      { name: "Foo", text: "class Foo\nend", code: "class Foo\nend", stale: false },
    ],
    methods: [
      { name: "sq", text: "def sq(n) = n * n", code: "def sq(n) = n * n", stale: false },
    ],
  };

  expect(stateUpdateFromPanes(withSnapshot)).toEqual({
    requires: ['require "json"'],
    classes: [{ name: "Foo", code: "class Foo\nend" }],
    methods: [{ name: "sq", code: "def sq(n) = n * n" }],
    deletedClasses: [],
    deletedMethods: [],
  });
});

test("StatePersistence emits definition tombstones only for removal actions", async () => {
  const updates: import("../src/statePersistence").StateUpdate[] = [];
  const persistence = new StatePersistence(
    async (update) => {
      updates.push(update);
      return { added: [], warnings: [] };
    },
    () => {},
  );

  persistence.observe(panesWithMethod("def sq(n) = n * n"));
  persistence.observe(emptyPanes(), { area: "methods", name: "sq" });
  persistence.observe(emptyPanes());
  await persistence.flush();

  expect(updates).toHaveLength(2);
  expect(updates[0].deletedMethods).toEqual([]);
  expect(updates[1].methods).toEqual([]);
  expect(updates[1].deletedMethods).toEqual(["sq"]);
});

test("ConsoleModel notifies the persistence observer for every synchronous snapshot", () => {
  const backend = {
    check: async () => true,
    eval: async () => 1,
    stdin: async () => {},
    interrupt: async () => "idle" as const,
  };
  const model = new ConsoleModel(backend, initialState());
  model.onEvent({ type: "started", generation: 1, version: "ruby" });
  const observed: string[] = [];
  model.setPanesObserver((panes) => {
    observed.push(panes.methods[0]?.code ?? "");
  });
  const snapshot = (code: string) => ({
    locals: [],
    ivars: [],
    classes: [],
    methods: [{ name: "sq", text: code, code }],
  });

  model.onEvent({
    type: "result",
    id: 1,
    status: "ok",
    snapshot: snapshot("def sq(n) = n * n"),
  });
  model.onEvent({
    type: "result",
    id: 2,
    status: "ok",
    snapshot: snapshot("def sq(n) = n * n + 1"),
  });

  expect(observed).toEqual(["def sq(n) = n * n", "def sq(n) = n * n + 1"]);
});

test("ConsoleModel remove passes definition deletion metadata to its observer", async () => {
  const backend = {
    check: async () => true,
    eval: async () => 1,
    stdin: async () => {},
    interrupt: async () => "idle" as const,
  };
  const state = initialState();
  const entry = {
    name: "sq",
    text: "def sq(n) = n * n",
    code: "def sq(n) = n * n",
    stale: true,
  };
  state.panes = { ...state.panes, methods: [entry] };
  const model = new ConsoleModel(backend, state);
  const removals: { area: string; name: string }[] = [];
  model.setPanesObserver((_panes, removal) => {
    if (removal) removals.push(removal);
  });

  await model.remove("methods", entry);

  expect(removals).toEqual([{ area: "methods", name: "sq" }]);
});
