import { test } from "node:test";
import assert from "node:assert/strict";

import { pickAccentRgb } from "./coverAccent.ts";

function makePixels(colors: [number, number, number, number][]): Uint8ClampedArray {
  const out = new Uint8ClampedArray(colors.length * 4);
  colors.forEach(([r, g, b, a], index) => {
    const offset = index * 4;
    out[offset] = r;
    out[offset + 1] = g;
    out[offset + 2] = b;
    out[offset + 3] = a;
  });
  return out;
}

test("picks_pure_purple_and_red_blocks", () => {
  const purple = pickAccentRgb(
    makePixels([
      [192, 72, 255, 255],
      [192, 72, 255, 255],
    ]),
  );
  assert.deepEqual(purple, [192, 72, 255]);

  const red = pickAccentRgb(
    makePixels([
      [255, 95, 87, 255],
      [255, 95, 87, 255],
    ]),
  );
  assert.deepEqual(red, [255, 95, 87]);
});

test("returns_null_for_gray_black_and_white", () => {
  const dull = pickAccentRgb(
    makePixels([
      [128, 128, 128, 255],
      [20, 20, 22, 255],
      [240, 240, 240, 255],
      [100, 108, 104, 255],
    ]),
  );
  assert.equal(dull, null);
});

test("returns_null_for_transparent_pixels", () => {
  const transparent = pickAccentRgb(
    makePixels([
      [255, 40, 40, 0],
      [80, 220, 140, 120],
    ]),
  );
  assert.equal(transparent, null);
});

test("ignores_gray_background_and_picks_colored_accent", () => {
  const mixed = pickAccentRgb(
    makePixels([
      [80, 80, 82, 255],
      [120, 120, 120, 255],
      [24, 24, 27, 255],
      [230, 232, 234, 255],
      [34, 197, 94, 255],
    ]),
  );
  assert.deepEqual(mixed, [34, 197, 94]);
});
