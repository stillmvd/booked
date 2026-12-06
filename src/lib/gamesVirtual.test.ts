import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BAND_GAP,
  GRID_GAP,
  HEAD_GAP,
  HEAD_HEIGHT,
  applyRowMeasurements,
  buildVirtualRows,
  computeVirtualLayout,
  estimateCardRowHeight,
  findGameRowIndex,
  gridColumns,
  visibleRowRange,
} from "./gamesVirtual.ts";

function makeItems(ids: number[]) {
  return ids.map((id) => ({ id }));
}

test("gridColumns для характерных ширин сетки", () => {
  assert.equal(gridColumns(0), 1);
  assert.equal(gridColumns(-100), 1);
  assert.equal(gridColumns(260), 1);
  assert.equal(gridColumns(760), 2);
  assert.equal(gridColumns(1280), 4);
  assert.equal(gridColumns(1920), 6);
});

test("estimateCardRowHeight учитывает колонки, минимальную ширину и вкладку Хочу", () => {
  const normal = estimateCardRowHeight(1200, 4, false);
  const wish = estimateCardRowHeight(1200, 4, true);
  assert.equal(normal - wish, 31);
  assert.equal(estimateCardRowHeight(80, 1, false), Math.round((120 * 9) / 16 + 176));
});

test("buildVirtualRows строит заголовки и строки карточек, пропуская пустые блоки", () => {
  const rows = buildVirtualRows(
    [
      { key: "empty", label: "Пустой", items: [] },
      { key: "today", label: "Сегодня", items: makeItems([1, 2, 3]) },
      { key: "week", label: "Неделя", items: makeItems([4]) },
    ],
    2,
  );

  assert.equal(rows.length, 5);
  assert.deepEqual(rows[0], { kind: "head", key: "head:today", label: "Сегодня", count: 3, firstBlock: true });
  assert.deepEqual(rows[1], {
    kind: "cards",
    key: "today:1",
    items: makeItems([1, 2]),
    firstInBlock: true,
    hasBlockHead: true,
  });
  assert.deepEqual(rows[2], {
    kind: "cards",
    key: "today:3",
    items: makeItems([3]),
    firstInBlock: false,
    hasBlockHead: true,
  });
  assert.deepEqual(rows[3], { kind: "head", key: "head:week", label: "Неделя", count: 1, firstBlock: false });
  assert.deepEqual(rows[4], {
    kind: "cards",
    key: "week:4",
    items: makeItems([4]),
    firstInBlock: true,
    hasBlockHead: true,
  });
});

test("buildVirtualRows без заголовков не создаёт head-строк", () => {
  const rows = buildVirtualRows(
    [
      { key: "all", label: "", items: makeItems([10, 11, 12, 13]) },
      { key: "extra", label: "", items: makeItems([14]) },
    ],
    3,
  );

  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    kind: "cards",
    key: "all:10",
    items: makeItems([10, 11, 12]),
    firstInBlock: true,
    hasBlockHead: false,
  });
  assert.deepEqual(rows[1], {
    kind: "cards",
    key: "all:13",
    items: makeItems([13]),
    firstInBlock: false,
    hasBlockHead: false,
  });
  assert.deepEqual(rows[2], {
    kind: "cards",
    key: "extra:14",
    items: makeItems([14]),
    firstInBlock: true,
    hasBlockHead: false,
  });
});

test("computeVirtualLayout точно соблюдает HEAD_GAP, GRID_GAP, BAND_GAP и кэш measured", () => {
  const rows = buildVirtualRows(
    [
      { key: "b1", label: "Блок 1", items: makeItems([1, 2, 3]) },
      { key: "b2", label: "Блок 2", items: makeItems([4]) },
      { key: "b3", label: "", items: makeItems([5]) },
    ],
    2,
  );
  const measured = new Map<string, number>([
    ["b1:1", 310],
    ["head:b2", 36],
  ]);

  const layout = computeVirtualLayout(rows, measured, 300);

  const y0 = 0;
  const y1 = y0 + HEAD_HEIGHT + HEAD_GAP;
  const y2 = y1 + 310 + GRID_GAP;
  const y3 = y2 + 300 + BAND_GAP;
  const y4 = y3 + 36 + HEAD_GAP;
  const y5 = y4 + 300 + BAND_GAP;
  const total = y5 + 300;

  assert.deepEqual(layout.offsets, [y0, y1, y2, y3, y4, y5]);
  assert.deepEqual(layout.heights, [HEAD_HEIGHT, 310, 300, 36, 300, 300]);
  assert.equal(layout.totalHeight, total);
});

test("computeVirtualLayout на пустых строках возвращает нули", () => {
  assert.deepEqual(computeVirtualLayout([], new Map(), 300), {
    offsets: [],
    heights: [],
    totalHeight: 0,
  });
});

test("visibleRowRange корректно работает для пустого, верха, середины, низа, overscan и 0px viewport", () => {
  assert.deepEqual(visibleRowRange([], [], 0, 800, 0), [0, 0]);

  const offsets = [0, 320, 640, 960, 1280];
  const heights = [300, 300, 300, 300, 300];

  assert.deepEqual(visibleRowRange(offsets, heights, 0, 500, 0), [0, 2]);
  assert.deepEqual(visibleRowRange(offsets, heights, 350, 900, 0), [1, 3]);
  assert.deepEqual(visibleRowRange(offsets, heights, 1100, 1800, 0), [3, 5]);
  assert.deepEqual(visibleRowRange(offsets, heights, 2000, 2500, 0), [5, 5]);
  assert.deepEqual(visibleRowRange(offsets, heights, 650, 900, 400), [0, 5]);
  assert.deepEqual(visibleRowRange(offsets, heights, 0, 0, 0), [0, 0]);
  assert.deepEqual(visibleRowRange(offsets, heights, 0, 0, 750), [0, 3]);
});

test("findGameRowIndex находит индекс строки с игрой или возвращает -1", () => {
  const rows = buildVirtualRows(
    [
      { key: "today", label: "Сегодня", items: makeItems([10, 20, 30]) },
      { key: "week", label: "Неделя", items: makeItems([40]) },
    ],
    2,
  );

  assert.equal(findGameRowIndex(rows, 10), 1);
  assert.equal(findGameRowIndex(rows, 20), 1);
  assert.equal(findGameRowIndex(rows, 30), 2);
  assert.equal(findGameRowIndex(rows, 40), 4);
  assert.equal(findGameRowIndex(rows, 999), -1);
});

test("applyRowMeasurements накапливает scrollAdjust только для строк выше viewTop", () => {
  const measured = new Map<string, number>([["r0", 310]]);
  const rowsIndex = new Map<string, number>([
    ["r0", 0],
    ["r1", 1],
    ["r2", 2],
    ["r3", 3],
  ]);
  const offsets = [0, 320, 640, 960];

  const noop = applyRowMeasurements(
    measured,
    [
      { key: "r0", height: 0 },
      { key: "r0", height: 310.4 },
      { key: "r1", height: 300.3 },
    ],
    rowsIndex,
    offsets,
    300,
    640,
  );
  assert.deepEqual(noop, { changed: false, scrollAdjust: 0 });
  assert.equal(measured.size, 1);

  const res = applyRowMeasurements(
    measured,
    [
      { key: "r0", height: 325 },
      { key: "r1", height: 290 },
      { key: "r2", height: 340 },
      { key: "r3", height: 315 },
    ],
    rowsIndex,
    offsets,
    300,
    640,
  );
  assert.equal(res.changed, true);
  assert.equal(res.scrollAdjust, 5);
  assert.equal(measured.get("r0"), 325);
  assert.equal(measured.get("r1"), 290);
  assert.equal(measured.get("r2"), 340);
  assert.equal(measured.get("r3"), 315);
});
