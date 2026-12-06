export const GRID_MIN_COL = 264;
export const GRID_GAP = 20;
export const BAND_GAP = 32;
export const HEAD_HEIGHT = 32;
export const HEAD_GAP = 12;
export const VIRTUAL_THRESHOLD = 48;
export const OVERSCAN_PX = 750;

export interface GamesBlockLike<T> {
  key: string;
  label: string;
  items: T[];
}

export type VirtualRow<T> =
  | { kind: "head"; key: string; label: string; count: number; firstBlock: boolean }
  | { kind: "cards"; key: string; items: T[]; firstInBlock: boolean; hasBlockHead: boolean };

export function gridColumns(width: number, minCol = GRID_MIN_COL, gap = GRID_GAP): number {
  if (width <= 0) return 1;
  return Math.max(1, Math.floor((width + gap) / (minCol + gap)));
}

export function estimateCardRowHeight(width: number, cols: number, isWish: boolean): number {
  const safeCols = Math.max(1, cols);
  const cardW = Math.max(120, (width - GRID_GAP * (safeCols - 1)) / safeCols);
  return Math.round((cardW * 9) / 16 + (isWish ? 145 : 176));
}

export function buildVirtualRows<T extends { id: number }>(
  blocks: readonly GamesBlockLike<T>[],
  cols: number,
): VirtualRow<T>[] {
  const safeCols = Math.max(1, cols);
  const rows: VirtualRow<T>[] = [];
  let firstBlock = true;
  for (const block of blocks) {
    if (block.items.length === 0) continue;
    const hasBlockHead = block.label !== "";
    if (hasBlockHead) {
      rows.push({
        kind: "head",
        key: `head:${block.key}`,
        label: block.label,
        count: block.items.length,
        firstBlock,
      });
    }
    for (let i = 0; i < block.items.length; i += safeCols) {
      const chunk = block.items.slice(i, i + safeCols);
      rows.push({
        kind: "cards",
        key: `${block.key}:${chunk[0].id}`,
        items: chunk,
        firstInBlock: i === 0,
        hasBlockHead,
      });
    }
    firstBlock = false;
  }
  return rows;
}

export function computeVirtualLayout<T>(
  rows: readonly VirtualRow<T>[],
  measured: ReadonlyMap<string, number>,
  defaultCardHeight: number,
): { offsets: number[]; heights: number[]; totalHeight: number } {
  const offsets: number[] = new Array(rows.length);
  const heights: number[] = new Array(rows.length);
  let y = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (i > 0) {
      const prev = rows[i - 1];
      if ((row.kind === "head" && !row.firstBlock) || (row.kind === "cards" && row.firstInBlock && !row.hasBlockHead)) {
        y += BAND_GAP;
      } else if (prev.kind === "head") {
        y += HEAD_GAP;
      } else {
        y += GRID_GAP;
      }
    }
    const height = measured.get(row.key) ?? (row.kind === "head" ? HEAD_HEIGHT : defaultCardHeight);
    offsets[i] = y;
    heights[i] = height;
    y += height;
  }
  return { offsets, heights, totalHeight: y };
}

export function visibleRowRange(
  offsets: readonly number[],
  heights: readonly number[],
  viewTop: number,
  viewBottom: number,
  overscanPx = OVERSCAN_PX,
): [number, number] {
  const count = offsets.length;
  if (count === 0) return [0, 0];
  const minTop = viewTop - overscanPx;
  const maxBottom = viewBottom + overscanPx;
  if (maxBottom <= minTop) return [0, 0];
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] + heights[mid] > minTop) hi = mid;
    else lo = mid + 1;
  }
  const start = lo;
  hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] >= maxBottom) hi = mid;
    else lo = mid + 1;
  }
  return [start, lo];
}

export function findGameRowIndex<T extends { id: number }>(rows: readonly VirtualRow<T>[], gameId: number): number {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind === "cards" && row.items.some((item) => item.id === gameId)) return i;
  }
  return -1;
}

export interface RowMeasureEntry {
  key: string;
  height: number;
}

export function applyRowMeasurements(
  measured: Map<string, number>,
  entries: readonly RowMeasureEntry[],
  rowsIndex: ReadonlyMap<string, number>,
  offsets: readonly number[],
  defaultHeight: number,
  viewTop: number,
): { changed: boolean; scrollAdjust: number } {
  let changed = false;
  let scrollAdjust = 0;
  for (const { key, height } of entries) {
    if (height <= 0) continue;
    const prev = measured.get(key) ?? defaultHeight;
    const delta = height - prev;
    if (Math.abs(delta) > 0.5) {
      measured.set(key, height);
      changed = true;
      const idx = rowsIndex.get(key);
      if (idx !== undefined && offsets[idx] < viewTop) {
        scrollAdjust += delta;
      }
    }
  }
  return { changed, scrollAdjust };
}
