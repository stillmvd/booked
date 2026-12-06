export type Rgb = [number, number, number];

const MAX_CACHE = 128;
const cache = new Map<string, Rgb | null>();

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function remember(src: string, value: Rgb | null) {
  if (cache.size >= MAX_CACHE && !cache.has(src)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(src, value);
}

export function pickAccentRgb(pixels: Uint8ClampedArray): Rgb | null {
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let total = 0;

  for (let i = 0; i + 3 < pixels.length; i += 4) {
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    const a = pixels[i + 3];
    if (a < 128) continue;

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (max < 42 || min > 225 || max - min < 26) continue;

    const sat = (max - min) / max;
    const midLuma = 1 - Math.abs((max + min) / 510 - 0.5) * 1.4;
    const weight = sat * (0.4 + 0.6 * midLuma);
    if (weight <= 0) continue;

    rSum += r * weight;
    gSum += g * weight;
    bSum += b * weight;
    total += weight;
  }

  if (total <= 0) return null;
  return [clampByte(rSum / total), clampByte(gSum / total), clampByte(bSum / total)];
}

export function extractCoverAccent(src: string): Promise<Rgb | null> {
  if (!src) return Promise.resolve(null);
  if (cache.has(src)) return Promise.resolve(cache.get(src) ?? null);
  if (typeof Image === "undefined" || typeof document === "undefined") {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";

    const finish = (value: Rgb | null) => {
      remember(src, value);
      resolve(value);
    };

    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = 16;
      canvas.height = 16;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        finish(null);
        return;
      }
      try {
        ctx.drawImage(img, 0, 0, 16, 16);
        const data = ctx.getImageData(0, 0, 16, 16).data;
        finish(pickAccentRgb(data));
      } catch {
        finish(null);
      }
    };

    img.onerror = () => finish(null);
    img.src = src;
  });
}
