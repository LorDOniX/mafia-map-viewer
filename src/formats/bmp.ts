// Minimal BMP decoder (BI_RGB 4/8/16/24/32 bpp) with Mafia-style color keying.
// Color key: first palette entry for 8-bit images, pure black otherwise.

export interface DecodedImage {
  width: number;
  height: number;
  /** RGBA8, top-down rows */
  data: Uint8Array;
  hasAlpha: boolean;
}

export function decodeBMP(buffer: ArrayBuffer, colorKey = false): DecodedImage {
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
  let keyR = 0,
    keyG = 0,
    keyB = 0;
  if (palette) {
    keyB = palette[0];
    keyG = palette[1];
    keyR = palette[2];
  }

  let hasAlpha = false;
  for (let y = 0; y < height; y++) {
    const srcRow = dataOffset + (topDown ? y : height - 1 - y) * stride;
    let o = y * width * 4;
    for (let x = 0; x < width; x++, o += 4) {
      let r: number, g: number, b: number;
      let a = 255;
      let keyed = false;
      switch (bpp) {
        case 8: {
          const idx = bytes[srcRow + x];
          b = palette![idx * 4];
          g = palette![idx * 4 + 1];
          r = palette![idx * 4 + 2];
          keyed = idx === 0;
          break;
        }
        case 4: {
          const byte = bytes[srcRow + (x >> 1)];
          const idx = x & 1 ? byte & 0x0f : byte >> 4;
          b = palette![idx * 4];
          g = palette![idx * 4 + 1];
          r = palette![idx * 4 + 2];
          keyed = idx === 0;
          break;
        }
        case 16: {
          const v = dv.getUint16(srcRow + x * 2, true);
          r = ((v >> 10) & 0x1f) << 3;
          g = ((v >> 5) & 0x1f) << 3;
          b = (v & 0x1f) << 3;
          keyed = r === keyR && g === keyG && b === keyB;
          break;
        }
        case 24: {
          const p = srcRow + x * 3;
          b = bytes[p];
          g = bytes[p + 1];
          r = bytes[p + 2];
          keyed = r === keyR && g === keyG && b === keyB;
          break;
        }
        case 32: {
          const p = srcRow + x * 4;
          b = bytes[p];
          g = bytes[p + 1];
          r = bytes[p + 2];
          keyed = r === keyR && g === keyG && b === keyB;
          break;
        }
        default:
          throw new Error(`BMP ${bpp} bpp not supported`);
      }
      if (colorKey && keyed) {
        a = 0;
        hasAlpha = true;
      }
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
      out[o + 3] = a;
    }
  }
  return { width, height, data: out, hasAlpha };
}
