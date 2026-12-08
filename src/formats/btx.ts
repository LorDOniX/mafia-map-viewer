// ".btx" = baked texture: BC1 (DXT1) blocks with precomputed mipmaps, ready for GPU upload.
// Layout: "BTX1", u16 width, u16 height, u8 format (0 = BC1 opaque, 1 = BC1 with 1-bit alpha),
// u8 mip count, u16 reserved, then the mip levels one after another (8 bytes per 4×4 block).
// Encoder is a small range-fit BC1 encoder (similar to stb_dxt's fast mode) – good enough for
// the low-resolution textures of the game and needs no native tools.

export const BTX_MAGIC = 0x31585442; // "BTX1" little endian

export interface BtxImage {
  width: number;
  height: number;
  alpha: boolean;
  mips: { width: number; height: number; data: Uint8Array }[];
}

export function parseBtx(buf: ArrayBuffer): BtxImage | null {
  const dv = new DataView(buf);
  if (buf.byteLength < 12 || dv.getUint32(0, true) !== BTX_MAGIC) return null;
  const width = dv.getUint16(4, true);
  const height = dv.getUint16(6, true);
  const alpha = dv.getUint8(8) === 1;
  const count = dv.getUint8(9);
  const mips: BtxImage["mips"] = [];
  let off = 12;
  let w = width;
  let h = height;
  for (let i = 0; i < count; i++) {
    const size = Math.ceil(w / 4) * Math.ceil(h / 4) * 8;
    mips.push({ width: w, height: h, data: new Uint8Array(buf, off, size) });
    off += size;
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
  }
  return { width, height, alpha, mips };
}

// ---------------- encoder (used by tools/prepare.ts) ----------------

const to565 = (r: number, g: number, b: number) => ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
const from565 = (c: number): [number, number, number] => {
  const r = (c >> 11) & 31;
  const g = (c >> 5) & 63;
  const b = c & 31;
  return [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)];
};

/** order endpoints for the mode, build the palette and choose the best index per pixel */
function pickIndices(px: Uint8Array, c0: number, c1: number, useAlpha: boolean, pal: Int32Array) {
  if (useAlpha ? c0 > c1 : c0 < c1) [c0, c1] = [c1, c0];
  if (!useAlpha && c0 === c1) {
    if (c1 > 0) c1--;
    else c0++;
  }
  const e0 = from565(c0);
  const e1 = from565(c1);
  for (let k = 0; k < 3; k++) {
    pal[k] = e0[k];
    pal[3 + k] = e1[k];
    if (useAlpha) {
      pal[6 + k] = (e0[k] + e1[k]) >> 1;
      pal[9 + k] = 0;
    } else {
      pal[6 + k] = (2 * e0[k] + e1[k]) / 3;
      pal[9 + k] = (e0[k] + 2 * e1[k]) / 3;
    }
  }
  let bits = 0;
  let err = 0;
  for (let i = 15; i >= 0; i--) {
    let best = 0;
    if (useAlpha && px[i * 4 + 3] < 128) best = 3;
    else {
      let bestD = Infinity;
      const n = useAlpha ? 3 : 4;
      for (let j = 0; j < n; j++) {
        const dr = px[i * 4] - pal[j * 3], dg = px[i * 4 + 1] - pal[j * 3 + 1], db = px[i * 4 + 2] - pal[j * 3 + 2];
        const d = dr * dr * 3 + dg * dg * 4 + db * db * 2;
        if (d < bestD) {
          bestD = d;
          best = j;
        }
      }
      err += bestD;
    }
    bits = ((bits << 2) | best) >>> 0;
  }
  return { c0, c1, bits, err };
}

/** encode one RGBA image (width, height multiples of 4 or smaller than 4) into BC1 blocks */
function encodeBC1(rgba: Uint8Array, width: number, height: number, alpha: boolean): Uint8Array {
  const bw = Math.ceil(width / 4);
  const bh = Math.ceil(height / 4);
  const out = new Uint8Array(bw * bh * 8);
  const px = new Uint8Array(16 * 4);
  const pal = new Int32Array(4 * 3);
  let o = 0;
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      // gather block (clamp at the image edge)
      let transparent = 0;
      for (let y = 0; y < 4; y++)
        for (let x = 0; x < 4; x++) {
          const sx = Math.min(bx * 4 + x, width - 1);
          const sy = Math.min(by * 4 + y, height - 1);
          const s = (sy * width + sx) * 4;
          const d = (y * 4 + x) * 4;
          px[d] = rgba[s];
          px[d + 1] = rgba[s + 1];
          px[d + 2] = rgba[s + 2];
          px[d + 3] = rgba[s + 3];
          if (alpha && rgba[s + 3] < 128) transparent++;
        }
      const useAlpha = alpha && transparent > 0;
      const opaque = (i: number) => !useAlpha || px[i * 4 + 3] >= 128;
      // principal axis of the colours (PCA by power iteration), endpoints = extreme pixels on it
      let n = 0, mr = 0, mg = 0, mb = 0;
      for (let i = 0; i < 16; i++)
        if (opaque(i)) {
          mr += px[i * 4];
          mg += px[i * 4 + 1];
          mb += px[i * 4 + 2];
          n++;
        }
      let c0 = 0;
      let c1 = 0;
      if (n) {
        mr /= n;
        mg /= n;
        mb /= n;
        let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
        for (let i = 0; i < 16; i++) {
          if (!opaque(i)) continue;
          const r = px[i * 4] - mr, g = px[i * 4 + 1] - mg, b = px[i * 4 + 2] - mb;
          xx += r * r;
          xy += r * g;
          xz += r * b;
          yy += g * g;
          yz += g * b;
          zz += b * b;
        }
        let vr = 1, vg = 1, vb = 1;
        for (let it = 0; it < 8; it++) {
          const r = xx * vr + xy * vg + xz * vb;
          const g = xy * vr + yy * vg + yz * vb;
          const b = xz * vr + yz * vg + zz * vb;
          const len = Math.max(Math.abs(r), Math.abs(g), Math.abs(b));
          if (len < 1e-6) break;
          vr = r / len;
          vg = g / len;
          vb = b / len;
        }
        let lo = Infinity, hi = -Infinity, iLo = 0, iHi = 0;
        for (let i = 0; i < 16; i++) {
          if (!opaque(i)) continue;
          const d = px[i * 4] * vr + px[i * 4 + 1] * vg + px[i * 4 + 2] * vb;
          if (d < lo) (lo = d), (iLo = i);
          if (d > hi) (hi = d), (iHi = i);
        }
        c0 = to565(px[iHi * 4], px[iHi * 4 + 1], px[iHi * 4 + 2]);
        c1 = to565(px[iLo * 4], px[iLo * 4 + 1], px[iLo * 4 + 2]);
      }
      const bits0 = pickIndices(px, c0, c1, useAlpha, pal);
      // one least-squares refinement of the endpoints for the chosen indices (4-colour mode)
      if (!useAlpha && n) {
        const w = [1, 0, 2 / 3, 1 / 3];
        let aa = 0, bb = 0, ab = 0;
        const ax = [0, 0, 0], bx2 = [0, 0, 0];
        for (let i = 0; i < 16; i++) {
          const a = w[(bits0.bits >>> (2 * i)) & 3];
          const b = 1 - a;
          aa += a * a;
          bb += b * b;
          ab += a * b;
          for (let k = 0; k < 3; k++) {
            ax[k] += a * px[i * 4 + k];
            bx2[k] += b * px[i * 4 + k];
          }
        }
        const det = aa * bb - ab * ab;
        if (Math.abs(det) > 1e-6) {
          const e0 = [0, 1, 2].map((k) => Math.round((ax[k] * bb - bx2[k] * ab) / det));
          const e1 = [0, 1, 2].map((k) => Math.round((bx2[k] * aa - ax[k] * ab) / det));
          const cl = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);
          const n0 = to565(cl(e0[0]), cl(e0[1]), cl(e0[2]));
          const n1 = to565(cl(e1[0]), cl(e1[1]), cl(e1[2]));
          const alt = pickIndices(px, n0, n1, false, pal);
          if (alt.err < bits0.err) Object.assign(bits0, alt);
        }
      }
      ({ c0, c1 } = bits0);
      const bits = bits0.bits;
      out[o++] = c0 & 255;
      out[o++] = c0 >> 8;
      out[o++] = c1 & 255;
      out[o++] = c1 >> 8;
      out[o++] = bits & 255;
      out[o++] = (bits >>> 8) & 255;
      out[o++] = (bits >>> 16) & 255;
      out[o++] = (bits >>> 24) & 255;
    }
  }
  return out;
}

/** 2×2 box filter; colour averaged over opaque pixels only (no dark fringes on colour-keyed edges) */
function downsample(src: Uint8Array, w: number, h: number): Uint8Array {
  const nw = Math.max(1, w >> 1);
  const nh = Math.max(1, h >> 1);
  const dst = new Uint8Array(nw * nh * 4);
  for (let y = 0; y < nh; y++)
    for (let x = 0; x < nw; x++) {
      let r = 0, g = 0, b = 0, a = 0, n = 0, all = 0;
      for (let dy = 0; dy < 2; dy++)
        for (let dx = 0; dx < 2; dx++) {
          const sx = Math.min(x * 2 + dx, w - 1);
          const sy = Math.min(y * 2 + dy, h - 1);
          const s = (sy * w + sx) * 4;
          a += src[s + 3];
          all++;
          if (src[s + 3] >= 128) {
            r += src[s];
            g += src[s + 1];
            b += src[s + 2];
            n++;
          }
        }
      const d = (y * nw + x) * 4;
      if (n) {
        dst[d] = r / n;
        dst[d + 1] = g / n;
        dst[d + 2] = b / n;
      }
      dst[d + 3] = a / all >= 128 ? 255 : 0;
    }
  return dst;
}

/** returns null when the size is not BC-compatible (base level must be a multiple of 4) */
export function encodeBtx(rgba: Uint8Array, width: number, height: number, alpha: boolean): Uint8Array | null {
  if (width % 4 || height % 4 || width > 65535 || height > 65535) return null;
  const levels: Uint8Array[] = [];
  let img = rgba;
  let w = width;
  let h = height;
  for (;;) {
    levels.push(encodeBC1(img, w, h, alpha));
    if (w === 1 && h === 1) break;
    img = downsample(img, w, h);
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
  }
  const total = 12 + levels.reduce((s, l) => s + l.length, 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, BTX_MAGIC, true);
  dv.setUint16(4, width, true);
  dv.setUint16(6, height, true);
  dv.setUint8(8, alpha ? 1 : 0);
  dv.setUint8(9, levels.length);
  let o = 12;
  for (const l of levels) {
    out.set(l, o);
    o += l.length;
  }
  return out;
}
