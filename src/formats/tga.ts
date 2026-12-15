// Minimal TGA decoder: true-colour (16/24/32 bpp), grey-scale and colour-mapped images, raw or RLE.
import type { DecodedImage } from "./bmp.ts";

export function decodeTGA(buffer: ArrayBuffer): DecodedImage {
  const b = new Uint8Array(buffer);
  const dv = new DataView(buffer);
  if (b.length < 18) throw new Error("TGA too short");
  const idLength = b[0];
  const cmapType = b[1];
  const imageType = b[2];
  const cmapFirst = dv.getUint16(3, true);
  const cmapLength = dv.getUint16(5, true);
  const cmapBits = b[7];
  const width = dv.getUint16(12, true);
  const height = dv.getUint16(14, true);
  const bpp = b[16];
  const desc = b[17];
  const rle = imageType >= 9;
  const kind = imageType & 7; // 1 colour-mapped, 2 true-colour, 3 grey
  if (![1, 2, 3].includes(kind)) throw new Error(`TGA image type ${imageType} not supported`);
  let p = 18 + idLength;
  let palette: Uint8Array | null = null;
  const cmapBytes = Math.ceil(cmapBits / 8);
  if (cmapType === 1) {
    palette = b.subarray(p, p + cmapLength * cmapBytes);
    p += cmapLength * cmapBytes;
  }
  const px = Math.ceil(bpp / 8);
  const out = new Uint8Array(width * height * 4);
  let hasAlpha = false;
  const put = (i: number, src: Uint8Array, o: number, size: number, isPalette: boolean) => {
    const d = i * 4;
    if (!isPalette && kind === 3) {
      out[d] = out[d + 1] = out[d + 2] = src[o];
      out[d + 3] = size === 2 ? src[o + 1] : 255;
    } else if (size === 2) {
      const v = src[o] | (src[o + 1] << 8);
      out[d] = ((v >> 10) & 31) * 8.226;
      out[d + 1] = ((v >> 5) & 31) * 8.226;
      out[d + 2] = (v & 31) * 8.226;
      out[d + 3] = 255;
    } else {
      out[d] = src[o + 2];
      out[d + 1] = src[o + 1];
      out[d + 2] = src[o];
      out[d + 3] = size === 4 ? src[o + 3] : 255;
    }
    if (out[d + 3] !== 255) hasAlpha = true;
  };
  const pixel = (i: number, o: number) => {
    if (kind === 1 && palette) {
      const idx = (px === 2 ? b[o] | (b[o + 1] << 8) : b[o]) - cmapFirst;
      put(i, palette, idx * cmapBytes, cmapBytes, true);
    } else put(i, b, o, px, false);
  };
  const n = width * height;
  if (!rle) {
    for (let i = 0; i < n; i++) pixel(i, p + i * px);
  } else {
    let i = 0;
    while (i < n && p < b.length) {
      const h = b[p++];
      const count = (h & 0x7f) + 1;
      if (h & 0x80) {
        for (let k = 0; k < count && i < n; k++) pixel(i++, p);
        p += px;
      } else {
        for (let k = 0; k < count && i < n; k++, p += px) pixel(i++, p);
      }
    }
  }
  // origin: bit 5 set = top-left; otherwise rows are stored bottom-up → flip to top-down like the BMP decoder
  if (!(desc & 0x20)) {
    const row = width * 4;
    const tmp = new Uint8Array(row);
    for (let y = 0; y < height >> 1; y++) {
      const a = y * row, c = (height - 1 - y) * row;
      tmp.set(out.subarray(a, a + row));
      out.copyWithin(a, c, c + row);
      out.set(tmp, c);
    }
  }
  return { width, height, data: out, hasAlpha };
}
