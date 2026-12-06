export const HISTORY_IMPORT = "history-import";

export interface HistoryVersion {
  version: number;
  code: string;
}

export interface HistoryItem {
  name: string;
  versions: HistoryVersion[];
}

export interface StateHistory {
  requires: HistoryVersion[];
  classes: HistoryItem[];
  methods: HistoryItem[];
  warnings: string[];
  hasHistory: boolean;
}

export type HistoryTab = "requires" | "functions" | "classes";

export interface HistoryRow {
  key: string;
  item: string;
  version: HistoryVersion;
}

export interface HistoryImportVersion {
  version: number;
  code: string;
}

export interface HistoryImportDefinition extends HistoryImportVersion {
  name: string;
}

export interface HistoryImportPayload {
  requires: HistoryImportVersion | null;
  classes: HistoryImportDefinition[];
  methods: HistoryImportDefinition[];
}

export interface HistoryImportStep {
  label: string;
  code: string;
}

export type HistorySelections = Record<HistoryTab, Record<string, number>>;

const REQUIREMENTS_ITEM = "requires";

function descending(versions: HistoryVersion[]): HistoryVersion[] {
  return [...versions].sort((a, b) => b.version - a.version);
}

function byName(items: HistoryItem[]): HistoryItem[] {
  return [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function rowsForHistoryTab(history: StateHistory, tab: HistoryTab): HistoryRow[] {
  if (tab === "requires") {
    return descending(history.requires).map((version) => ({
      key: `${REQUIREMENTS_ITEM}:${version.version}`,
      item: REQUIREMENTS_ITEM,
      version,
    }));
  }
  const items = tab === "classes" ? history.classes : history.methods;
  return byName(items).flatMap((item) =>
    descending(item.versions).map((version) => ({
      key: `${item.name}:${version.version}`,
      item: item.name,
      version,
    })),
  );
}

export function defaultHistorySelections(history: StateHistory): HistorySelections {
  const selections: HistorySelections = { requires: {}, functions: {}, classes: {} };
  for (const tab of ["requires", "functions", "classes"] as const) {
    const seen = new Set<string>();
    for (const row of rowsForHistoryTab(history, tab)) {
      if (seen.has(row.item)) continue;
      seen.add(row.item);
      selections[tab][row.item] = row.version.version;
    }
  }
  return selections;
}

function chooseVersion(
  versions: HistoryVersion[],
  selected: number | undefined,
): HistoryVersion | null {
  const ordered = descending(versions);
  return ordered.find((version) => version.version === selected) ?? ordered[0] ?? null;
}

function selectedDefinitions(
  items: HistoryItem[],
  selections: Record<string, number>,
): HistoryImportDefinition[] {
  return byName(items).flatMap((item) => {
    const version = chooseVersion(item.versions, selections[item.name]);
    return version ? [{ name: item.name, version: version.version, code: version.code }] : [];
  });
}

export function buildHistoryImport(
  history: StateHistory,
  selections: HistorySelections,
): HistoryImportPayload {
  const requires = chooseVersion(history.requires, selections.requires[REQUIREMENTS_ITEM]);
  return {
    requires: requires ? { version: requires.version, code: requires.code } : null,
    classes: selectedDefinitions(history.classes, selections.classes),
    methods: selectedDefinitions(history.methods, selections.functions),
  };
}

export function historyImportSteps(payload: HistoryImportPayload): HistoryImportStep[] {
  const steps: HistoryImportStep[] = [];
  if (payload.requires) {
    for (const line of payload.requires.code.split("\n")) {
      const code = line.trim();
      if (code) {
        steps.push({ label: `requires version ${payload.requires.version}`, code });
      }
    }
  }
  for (const item of payload.classes) {
    if (item.code.trim()) {
      steps.push({ label: `class ${item.name} version ${item.version}`, code: item.code });
    }
  }
  for (const item of payload.methods) {
    if (item.code.trim()) {
      steps.push({ label: `function ${item.name} version ${item.version}`, code: item.code });
    }
  }
  return steps;
}
