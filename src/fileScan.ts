export interface FileScanView {
  lineCount: number | null;
  scannedLines: number;
}

export function realLineCount(view: FileScanView): number {
  return view.lineCount ?? view.scannedLines;
}

export function isEndPlaceholder(view: FileScanView, index: number): boolean {
  return view.lineCount === null && index === view.scannedLines - 1;
}

export function lineNumberLabel(view: FileScanView, index: number): string {
  return isEndPlaceholder(view, index) ? "..." : String(index + 1);
}

export function lineNumberWidth(view: FileScanView): number {
  if (view.lineCount !== null) return String(Math.max(1, view.lineCount)).length;
  return Math.max(3, String(Math.max(1, view.scannedLines)).length);
}
