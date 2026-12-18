// Minimal BMP decoder (BI_RGB 4/8/16/24/32 bpp) with Mafia-style color keying.
// Color key: first palette entry for 4/8-bit images. True-colour images (e.g. upscaled texture packs,
// whose wheels use 0,21,0, foliage 0,18,0 or 228,202,0…) fill the keyed area with one flat colour:
// see trueColorKey(); pure black when no such colour stands out.

export interface DecodedImage {
  width: number;
  height: number;
  /** RGBA8, top-down rows */
  data: Uint8Array;
  hasAlpha: boolean;
}

/**
 * `key` (true-colour images only): exact key colour 0xRRGGBB known from the game's original 8-bit texture
 * (prepare.ts → colorkeys.json), -1 = the original has no transparent pixels; undefined = guess (trueColorKey).
 */
export function decodeBMP(buffer: ArrayBuffer, colorKey = false, key?: number): DecodedImage {
  const dv = new DataView(buffer);
  if (dv.getUint16(0, true) !== 0x4d42) throw new Error("Not a BMP file");
  const dataOffset = dv.getUint32(10, true);
  const headerSize = dv.getUint32(14, true);
  const width = dv.getInt32(18, true);
  const rawHeight = dv.getInt32(22, true);
  const bpp = dv.getUint16(28, true);
  const compression = headerSize >= 40 ? dv.getUint32(30, true) : 0;
  let paletteSize = headerSize >= 40 ? dv.getUint32(46, true) : 0;
  if (compression !== 0 && compression !== 3) throw new Error(`BMP compression ${compression} not supported`);

  const topDown = rawHeight < 0;
  const height = Math.abs(rawHeight);
  const bytes = new Uint8Array(buffer);
  const out = new Uint8Array(width * height * 4);

  let palette: Uint8Array | null = null;
  if (bpp <= 8) {
    if (!paletteSize) paletteSize = 1 << bpp;
    palette = bytes.subarray(14 + headerSize, 14 + headerSize + paletteSize * 4); // BGRX
  }
  const stride = Math.ceil((width * bpp) / 32) * 4;
  // palette images: pixels with index 0
  const paletteKeyed = colorKey && palette ? new Uint8Array(width * height) : null;

  for (let y = 0; y < height; y++) {
    const srcRow = dataOffset + (topDown ? y : height - 1 - y) * stride;
    let o = y * width * 4;
    for (let x = 0; x < width; x++, o += 4) {
      let r: number, g: number, b: number;
      switch (bpp) {
        case 8: {
          const idx = bytes[srcRow + x];
          b = palette![idx * 4];
          g = palette![idx * 4 + 1];
          r = palette![idx * 4 + 2];
          if (paletteKeyed && idx === 0) paletteKeyed[o >> 2] = 1;
          break;
        }
        case 4: {
          const byte = bytes[srcRow + (x >> 1)];
          const idx = x & 1 ? byte & 0x0f : byte >> 4;
          b = palette![idx * 4];
          g = palette![idx * 4 + 1];
          r = palette![idx * 4 + 2];
          if (paletteKeyed && idx === 0) paletteKeyed[o >> 2] = 1;
          break;
        }
        case 16: {
          const v = dv.getUint16(srcRow + x * 2, true);
          r = ((v >> 10) & 0x1f) << 3;
          g = ((v >> 5) & 0x1f) << 3;
          b = (v & 0x1f) << 3;
          break;
        }
        case 24: {
          const p = srcRow + x * 3;
          b = bytes[p];
          g = bytes[p + 1];
          r = bytes[p + 2];
          break;
        }
        case 32: {
          const p = srcRow + x * 4;
          b = bytes[p];
          g = bytes[p + 1];
          r = bytes[p + 2];
          break;
        }
        default:
          throw new Error(`BMP ${bpp} bpp not supported`);
      }
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
      out[o + 3] = 255;
    }
  }
  if (!colorKey) return { width, height, data: out, hasAlpha: false };

  let keyed = 0;
  if (paletteKeyed) {
    for (let p = 0; p < paletteKeyed.length; p++)
      if (paletteKeyed[p]) {
        out[p * 4 + 3] = 0;
        keyed++;
      }
  } else {
    const k = key ?? trueColorKey(out);
    if (k >= 0)
      for (let o = 0; o < out.length; o += 4)
        if (((out[o] << 16) | (out[o + 1] << 8) | out[o + 2]) === k) {
          out[o + 3] = 0;
          keyed++;
        }
  }
  if (keyed) bleedIntoKeyed(out, width, height);
  return { width, height, data: out, hasAlpha: keyed > 0 };
}

/**
 * Key colour of an upscaled true-colour texture from the game's original palette image: the most frequent
 * colour of `hd` (decoded without key) under the original's transparent pixels (`original` decoded with key).
 * -1 = the original has nothing transparent; null = no colour dominates there (keep guessing).
 */
export function keyFromOriginal(hd: DecodedImage, original: DecodedImage): number | null {
  const counts = new Map<number, number>();
  let n = 0;
  const step = Math.max(1, Math.floor(Math.sqrt((hd.width * hd.height) / 262144)));
  for (let y = 0; y < hd.height; y += step) {
    const oy = Math.min(original.height - 1, Math.floor(((y + 0.5) * original.height) / hd.height));
    for (let x = 0; x < hd.width; x += step) {
      const ox = Math.min(original.width - 1, Math.floor(((x + 0.5) * original.width) / hd.width));
      if (original.data[(oy * original.width + ox) * 4 + 3]) continue;
      const o = (y * hd.width + x) * 4;
      const c = (hd.data[o] << 16) | (hd.data[o + 1] << 8) | hd.data[o + 2];
      counts.set(c, (counts.get(c) ?? 0) + 1);
      n++;
    }
  }
  if (!original.hasAlpha) return -1;
  // the packs are not always a uniform upscale (other aspect ratio), so the mask is only roughly aligned:
  // the key colour has to clearly beat every other colour under it
  let best = 0;
  let bestCount = 0;
  let second = 0;
  for (const [c, k] of counts)
    if (k > bestCount) {
      second = bestCount;
      best = c;
      bestCount = k;
    } else if (k > second) second = k;
  return n && bestCount >= n * 0.2 && bestCount >= second * 5 ? best : null;
}

/**
 * Key colour (0xRRGGBB) of a true-colour image: its most frequent colour when that is a flat
 * background (≥ 20 % of the pixels) or a "(0,g,0)" key green of the texture packs (≥ 1 %), else black.
 */
function trueColorKey(rgba: Uint8Array): number {
  const pixels = rgba.length >> 2;
  const step = Math.max(1, Math.floor(pixels / 65536)) * 4; // a sample is enough to find a dominant colour
  const counts = new Map<number, number>();
  let samples = 0;
  for (let o = 0; o < rgba.length; o += step, samples++) {
    const c = (rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2];
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  let best = 0;
  let bestCount = 0;
  for (const [c, n] of counts)
    if (n > bestCount) {
      best = c;
      bestCount = n;
    }
  const share = bestCount / samples;
  const keyGreen = (best & 0xff00ff) === 0;
  return share >= 0.2 || (keyGreen && share >= 0.01) ? best : 0;
}

/**
 * Keyed pixels next to visible ones take the average colour of those neighbours, so bilinear filtering
 * and mipmaps do not blend the key colour into the edges (dark fringes).
 */
function bleedIntoKeyed(rgba: Uint8Array, width: number, height: number) {
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (rgba[o + 3]) continue;
      let r = 0, g = 0, b = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const s = (ny * width + nx) * 4;
          if (!rgba[s + 3]) continue;
          r += rgba[s];
          g += rgba[s + 1];
          b += rgba[s + 2];
          n++;
        }
      }
      if (n) {
        rgba[o] = r / n;
        rgba[o + 1] = g / n;
        rgba[o + 2] = b / n;
      }
    }
}
