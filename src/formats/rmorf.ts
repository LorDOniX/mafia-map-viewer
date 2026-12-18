// missions/*/rmorf.bin – "random morph": objects whose morph targets the game blends on its own
// (laundry on a line, flags, the petrol pump hoses, harbour water).
//   u32 file size, f32 (always 0.1), u32 group count, then per group:
//   u32 object count, u32 flags (0 / 1 / 128 / 129), u32 time ms, u32 extra random time ms, u32 (1), u32 (1),
//   object count × zero-terminated "object.frame" (scene2 object + frame of its model) or "frame" (scene.4ds frame)

export interface RmorfGroup {
  flags: number;
  /** ms per blend to the next target */
  time: number;
  /** + up to this many ms at random */
  random: number;
  objects: { object: string | null; frame: string }[];
}

export function parseRmorf(buf: ArrayBuffer): RmorfGroup[] {
  const v = new DataView(buf);
  const b = new Uint8Array(buf);
  const out: RmorfGroup[] = [];
  if (buf.byteLength < 12) return out;
  const n = v.getUint32(8, true);
  let o = 12;
  for (let g = 0; g < n && o + 24 <= buf.byteLength; g++) {
    const count = v.getUint32(o, true);
    const group: RmorfGroup = { flags: v.getUint32(o + 4, true), time: v.getUint32(o + 8, true), random: v.getUint32(o + 12, true), objects: [] };
    o += 24;
    for (let i = 0; i < count && o < buf.byteLength; i++) {
      let e = o;
      while (e < buf.byteLength && b[e]) e++;
      const name = new TextDecoder("windows-1250").decode(b.subarray(o, e));
      o = e + 1;
      const dot = name.lastIndexOf(".");
      group.objects.push(dot < 0 ? { object: null, frame: name } : { object: name.slice(0, dot), frame: name.slice(dot + 1) });
    }
    out.push(group);
  }
  return out;
}
