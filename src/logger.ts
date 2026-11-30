export const LOGGER_MAX_LINES = 200;

export interface LoggerEntry {
  tag: string;
  lines: string[];
}

export class LoggerModel {
  entries: LoggerEntry[] = [];

  get(tag: string): LoggerEntry | undefined {
    return this.entries.find((e) => e.tag === tag);
  }

  open(tag: string): LoggerEntry {
    let e = this.get(tag);
    if (!e) {
      e = { tag, lines: [] };
      this.entries.push(e);
    }
    return e;
  }

  log(tag: string, lines: string[]): boolean {
    const e = this.get(tag);
    if (!e) return false;
    e.lines.push(...lines);
    if (e.lines.length > LOGGER_MAX_LINES) {
      e.lines.splice(0, e.lines.length - LOGGER_MAX_LINES);
    }
    return true;
  }

  clear(tag: string): boolean {
    const e = this.get(tag);
    if (!e) return false;
    e.lines.splice(0);
    return true;
  }

  remove(tag: string): boolean {
    const i = this.entries.findIndex((e) => e.tag === tag);
    if (i < 0) return false;
    this.entries.splice(i, 1);
    return true;
  }
}

export function lastLine(e: LoggerEntry): string {
  return e.lines.length ? e.lines[e.lines.length - 1] : "";
}

export const LOGGER_READY = "logger-ready";
export const LOGGER_LINES = "logger-lines";
export const LOGGER_CLEAR = "logger-clear";

export interface LoggerReady {
  label: string;
}

export interface LoggerLines {
  tag: string;
  lines: string[];
}
