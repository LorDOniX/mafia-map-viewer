// missions/*/clusters.seg – "AISEG-V1.1-JIPO": the AI's walkable areas (clusters). Derived from the data, no reference
// exists; every one of the game's 53 files parses to the byte.
//   char[16] magic, u32 count, then per area:
//   u32 flags, f32 radius, vec3 centre (radius + centre 0xCDCDCDCD = unset in door-only areas),
//   u32 n + n × u32 = indices of the check.bin points (AI paths) inside the area,
//   flags & 1: 40 B, flags & 2: 52 B, flags & 4: 16 B (edge directions / widths),
//   (flags >>> 28) blocks, their kinds in the nibbles from bit 4:
//     1 = door: vec3 position, char[32] object name ("bar_door_ch1"), vec3 (0, height, 0) – 56 B
//     2 = passage to a neighbour area: vec3 position, 3 × 2D direction, 2.0, width, 0 – 48 B
//         (some missions store 8 more bytes; the length is chosen so that a valid area follows)

export interface AiPassage {
  position: [number, number, number];
  /** door object name for door passages */
  door?: string;
}

export interface AiArea {
  flags: number;
  radius: number | null;
  centre: [number, number, number] | null;
  /** check.bin point indices */
  points: number[];
  passages: AiPassage[];
}

const CD = 0xcdcdcdcd;

export function parseClustersSeg(buf: ArrayBuffer): AiArea[] {
  const v = new DataView(buf);
  const b = new Uint8Array(buf);
  const len = buf.byteLength;
  if (len < 20 || String.fromCharCode(...b.subarray(0, 5)) !== "AISEG") return [];
  const u = (o: number) => v.getUint32(o, true);
  const f = (o: number) => v.getFloat32(o, true);
  const blockKinds = (t: number) => Array.from({ length: t >>> 28 }, (_, k) => (t >>> (4 + 4 * k)) & 0xf);
  const valid = (o: number): boolean => {
    if (o === len) return true;
    if (o + 24 > len) return false;
    const t = u(o);
    if (t === 0 || t === CD || t & 8) return false;
    const nb = t >>> 28;
    if (!nb && !(t & 7)) return false;
    if ((t >>> 4) & 0xffffff && ((t >>> 4) & 0xffffff) >>> (4 * nb)) return false;
    if (blockKinds(t).some((k) => k < 1 || k > 2)) return false;
    const r = u(o + 4);
    if (r !== CD && !(f(o + 4) > 0.01 && f(o + 4) < 2000)) return false;
    for (const k of [8, 12, 16]) if (u(o + k) !== CD && !(Math.abs(f(o + k)) < 10000)) return false;
    const n = u(o + 20);
    return n <= 500 && o + 24 + n * 4 <= len;
  };
  const str = (o: number) => {
    let e = o;
    while (e < o + 32 && b[e] && b[e] !== 0xcd) e++;
    return new TextDecoder("windows-1250").decode(b.subarray(o, e));
  };

  const out: AiArea[] = [];
  const count = u(16);
  let o = 20;
  for (let i = 0; i < count; i++) {
    if (!valid(o) || o === len) break;
    const t = u(o);
    const n = u(o + 20);
    const area: AiArea = {
      flags: t,
      radius: u(o + 4) === CD ? null : f(o + 4),
      centre: u(o + 8) === CD ? null : [f(o + 8), f(o + 12), f(o + 16)],
      points: Array.from({ length: n }, (_, k) => u(o + 24 + k * 4)),
      passages: [],
    };
    const kinds = blockKinds(t);
    const n2 = kinds.filter((k) => k === 2).length;
    const blocksAt = o + 24 + n * 4 + (t & 1 ? 40 : 0) + (t & 2 ? 52 : 0) + (t & 4 ? 16 : 0);
    const base = blocksAt - o + kinds.reduce((s, k) => s + (k === 1 ? 56 : 48), 0);
    // passages with 8 extra bytes: as many as needed for a valid next area
    let extra = -1;
    for (let j = 0; j <= n2 && extra < 0; j++) {
      const next = o + base + 8 * j;
      if (valid(next) && (i === count - 1 ? next === len : next < len)) extra = j;
    }
    if (extra < 0) break;
    // which passages are the longer ones is not stored: the next block must start with a position near this one
    let p = blocksAt;
    let longLeft = extra;
    kinds.forEach((k, bi) => {
      const pos: [number, number, number] = [f(p), f(p + 4), f(p + 8)];
      if (k === 1) {
        area.passages.push({ position: pos, door: str(p + 12) });
        p += 56;
        return;
      }
      area.passages.push({ position: pos });
      let size = 48;
      if (longLeft > 0) {
        const left = kinds.length - 1 - bi;
        const near = (q: number) => Math.hypot(f(q) - pos[0], f(q + 4) - pos[1], f(q + 8) - pos[2]);
        if (left === 0 || longLeft > kinds.slice(bi + 1).filter((x) => x === 2).length || near(p + 56) < near(p + 48)) size = 56;
      }
      if (size === 56) longLeft--;
      p += size;
    });
    out.push(area);
    o += base + 8 * extra;
  }
  return out;
}
