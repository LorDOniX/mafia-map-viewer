// models/*.6ds – shadow volumes of cars ("fordtruns.6ds", the "…S.i3d" model of carcyclopedia.def) and people
// (shadowman / shadowgirl: one closed piece per bone).
//   "6DS\0", u16 version (2), u64 FILETIME, u16 vertex count, u16 index count, u16 object count,
//   vertices (3 × f32 each), indices (u16, triangles, per object counted from its first vertex),
//   per object: u32 vertex count, u32 triangle count, u8 n + name[n] (the frame / bone it hangs on: "BODY", "r_foot")

export interface ShadowPiece {
  /** frame / bone name */
  name: string;
  positions: Float32Array;
  indices: Uint16Array;
}

export function parse6DS(buf: ArrayBuffer): ShadowPiece[] {
  const v = new DataView(buf);
  const b = new Uint8Array(buf);
  if (String.fromCharCode(b[0], b[1], b[2]) !== "6DS") return [];
  const nv = v.getUint16(14, true);
  const ni = v.getUint16(16, true);
  const no = v.getUint16(18, true);
  const pos = new Float32Array(buf.slice(20, 20 + nv * 12));
  let o = 20 + nv * 12;
  const idx = new Uint16Array(ni);
  for (let i = 0; i < ni; i++, o += 2) idx[i] = v.getUint16(o, true);
  const out: ShadowPiece[] = [];
  let vStart = 0;
  let iStart = 0;
  for (let k = 0; k < no && o + 9 <= buf.byteLength; k++) {
    const vc = v.getUint32(o, true);
    const tc = v.getUint32(o + 4, true);
    const l = b[o + 8];
    const name = new TextDecoder("windows-1250").decode(b.subarray(o + 9, o + 9 + l));
    o += 9 + l;
    out.push({ name, positions: pos.slice(vStart * 3, (vStart + vc) * 3), indices: idx.slice(iStart, iStart + tc * 3) });
    vStart += vc;
    iStart += tc * 3;
  }
  return out;
}
