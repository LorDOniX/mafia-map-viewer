// Mission effects: missions/*/effects.bin (A1.dta) – particle effects the mission places at start
// (chimney smoke at Salieri's bar, a fire in a barrel, the steamer's smoke, the villa's fountain…).
//   chunks u16 kind + u32 size (incl. the 6-byte header), like .chg:
//   100  container (may hold the others, or be just an empty 6-byte header)
//   1000 placed effect: 4×4 matrix (row-major, translation in the last row; mission space) + u32 effect id
//   1001 name of the object the previous effect belongs to ("firebarel")
// Effect ids are the lines of tables/effects.txt ("6 - Fire", "38 - smoke_saliery"); their particle setup
// is in tables/effects.tbl (not decoded).

export interface PlacedEffect {
  id: number;
  /** column-major (three.js Matrix4.fromArray) */
  matrix: number[];
  /** object it belongs to (chunk 1001), if any */
  owner?: string;
}

export function parseEffectsBin(buf: ArrayBuffer): PlacedEffect[] {
  const v = new DataView(buf);
  const b = new Uint8Array(buf);
  const out: PlacedEffect[] = [];
  const walk = (o: number, end: number) => {
    while (o + 6 <= end) {
      const kind = v.getUint16(o, true);
      const size = v.getUint32(o + 2, true);
      if (size < 6 || o + size > end) return;
      const d = o + 6;
      if (kind === 100) walk(d, o + size);
      else if (kind === 1000 && size >= 6 + 68) {
        // stored row-major with the translation in the 4th row = three's column-major layout as is
        const matrix = Array.from({ length: 16 }, (_, i) => v.getFloat32(d + i * 4, true));
        out.push({ id: v.getUint32(d + 64, true), matrix });
      } else if (kind === 1001 && out.length) {
        let e = d;
        while (e < o + size && b[e]) e++;
        out[out.length - 1].owner = String.fromCharCode(...b.subarray(d, e));
      }
      o += size;
    }
  };
  walk(0, buf.byteLength);
  return out;
}

/** tables/effects.txt: "N - name" per line */
export function parseEffectNames(text: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s*-\s*(.+?)\s*$/.exec(line);
    if (m) out.set(Number(m[1]), m[2]);
  }
  return out;
}
