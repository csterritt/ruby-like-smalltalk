import type { PaneEntry, Panes } from "./snapshot";

export interface StoredDefinition {
  name: string;
  code: string;
}

export interface StoredState {
  requires: string[];
  classes: StoredDefinition[];
  methods: StoredDefinition[];
  warnings: string[];
}

export interface StateUpdate {
  requires: string[];
  classes: StoredDefinition[];
  methods: StoredDefinition[];
  deletedClasses: string[];
  deletedMethods: string[];
}

export interface PaneRemoval {
  area: keyof Panes;
  name: string;
}

function staleEntry(name: string, code: string): PaneEntry {
  return { name, text: code, code, stale: true };
}

function prependMissing(existing: PaneEntry[], restored: PaneEntry[]): PaneEntry[] {
  const names = new Set(existing.map((entry) => entry.name));
  return [...restored.filter((entry) => !names.has(entry.name)), ...existing];
}

export function mergePersistedState(panes: Panes, stored: StoredState): Panes {
  return {
    requires: prependMissing(
      panes.requires,
      stored.requires.map((line) => staleEntry(line, line)),
    ),
    vars: panes.vars,
    classes: prependMissing(
      panes.classes,
      stored.classes.map((def) => staleEntry(def.name, def.code)),
    ),
    methods: prependMissing(
      panes.methods,
      stored.methods.map((def) => staleEntry(def.name, def.code)),
    ),
  };
}

function requireLines(entries: PaneEntry[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of entries) {
    const line = (entry.code ?? entry.text).trim();
    if (line && !seen.has(line)) {
      seen.add(line);
      out.push(line);
    }
  }
  return out;
}

function definitions(entries: PaneEntry[]): StoredDefinition[] {
  const out: StoredDefinition[] = [];
  const byName = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.code || entry.code.trim() === "") continue;
    const def = { name: entry.name, code: entry.code };
    const index = byName.get(entry.name);
    if (index === undefined) {
      byName.set(entry.name, out.length);
      out.push(def);
    } else {
      out[index] = def;
    }
  }
  return out;
}

export function stateUpdateFromPanes(panes: Panes): StateUpdate {
  return {
    requires: requireLines(panes.requires),
    classes: definitions(panes.classes),
    methods: definitions(panes.methods),
    deletedClasses: [],
    deletedMethods: [],
  };
}

export function stateFingerprint(update: StateUpdate): string {
  return JSON.stringify(update);
}

export interface SaveReport {
  added: string[];
  warnings: string[];
}

export type SaveState = (update: StateUpdate) => Promise<SaveReport>;
export type NotifyStateWarning = (text: string) => void;

const EMPTY_UPDATE: StateUpdate = {
  requires: [],
  classes: [],
  methods: [],
  deletedClasses: [],
  deletedMethods: [],
};

function contentFingerprint(update: StateUpdate): string {
  return stateFingerprint({
    ...update,
    deletedClasses: [],
    deletedMethods: [],
  });
}

export class StatePersistence {
  private queue: StateUpdate[] = [];
  private pumpPromise: Promise<void> | null = null;
  private lastContentFingerprint = contentFingerprint(EMPTY_UPDATE);

  constructor(
    private save: SaveState,
    private notify: NotifyStateWarning,
  ) {}

  observe(panes: Panes, removal?: PaneRemoval) {
    const update = stateUpdateFromPanes(panes);
    if (removal?.area === "classes") update.deletedClasses.push(removal.name);
    if (removal?.area === "methods") update.deletedMethods.push(removal.name);
    const fingerprint = contentFingerprint(update);
    const hasDeletion = update.deletedClasses.length > 0 || update.deletedMethods.length > 0;
    if (!hasDeletion && fingerprint === this.lastContentFingerprint) return;
    this.lastContentFingerprint = fingerprint;
    this.queue.push(update);
    this.startPump();
  }

  async flush(): Promise<void> {
    while (this.pumpPromise) {
      await this.pumpPromise;
    }
  }

  private startPump() {
    if (this.pumpPromise) return;
    this.pumpPromise = this.pump().finally(() => {
      this.pumpPromise = null;
      if (this.queue.length > 0) this.startPump();
    });
  }

  private async pump() {
    while (this.queue.length > 0) {
      const update = this.queue.shift()!;
      try {
        const report = await this.save(update);
        if (report.warnings.length > 0) {
          const extra = report.warnings.length - 1;
          this.notify(
            `State archive warning: ${report.warnings[0]}${extra > 0 ? ` (+${extra} more)` : ""}`,
          );
        }
      } catch (error) {
        this.notify(`Could not save workspace state: ${String(error)}`);
      }
    }
  }
}
