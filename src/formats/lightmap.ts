// Parser for Mafia 1 lightmaps (scene2.bin chunk 0x40a0 inside a frame's object chunk, marked by 0x4090 "LMAP").
// Reverse engineered from the game data:
//   u8 1, u8 0x21 (version), u8 type (5 = per-vertex colours, 6 = bitmaps), u32 lodCount, f32 texel size, f32 angle, u8 1
//   type 5, per LOD: u16 vertexCount, u16, u16, vertexCount × BGRA
//   type 6, per LOD: u16 vertexCount, u16 bitmapCount, u16 faceGroupCount,
//                    bitmaps: u8 kind (0 = u32 1, u32 w, u32 h, w*h RGB | 1 = BGRA colour, u32 1, u32 3, u32 3),
//                    u32 n, n × (f32 u, f32 v), n × (u16 source vertex, u16 bitmap),
//                    u32 indexCount, indexCount × u16 (triangles over the n lightmap vertices),
//                    per face group: u32 faceCount, faceCount × u16 bitmap
import { BinaryReader } from "./binary.ts";

export interface LightmapBitmap {
  width: number;
  height: number;
  /** RGB, width*height*3 */
  pixels: Uint8Array;
}

export interface BitmapLightmapLod {
  bitmaps: LightmapBitmap[];
  /** per lightmap vertex: uv inside its bitmap */
  uv: Float32Array;
  /** per lightmap vertex: index of the 4DS vertex it copies */
  sourceVertex: Uint16Array;
  /** per lightmap vertex: bitmap index */
  bitmap: Uint16Array;
  /** triangle list over lightmap vertices, face groups in the 4DS order */
  indices: Uint16Array;
  faceGroupFaces: number[];
}

export type Lightmap =
  | { type: "vertex"; lods: { colors: Uint8Array /* RGBA per vertex */ }[] }
  | { type: "bitmap"; lods: BitmapLightmapLod[] };

export function parseLightmap(data: Uint8Array): Lightmap | null {
  const r = new BinaryReader(data);
  r.u8();
  if (r.u8() !== 0x21) return null;
  const type = r.u8();
  const lodCount = r.u32();
  r.f32();
  r.f32();
  r.u8();
  if (type === 5) {
    const lods = [];
    for (let l = 0; l < lodCount; l++) {
      const n = r.u16();
      r.u16();
      r.u16();
      const colors = new Uint8Array(n * 4);
      for (let i = 0; i < n; i++) {
        const b = r.u8(), g = r.u8(), rr = r.u8(), a = r.u8();
        colors.set([rr, g, b, a], i * 4);
      }
      lods.push({ colors });
    }
    return { type: "vertex", lods };
  }
  if (type !== 6) return null;
  const lods: BitmapLightmapLod[] = [];
  for (let l = 0; l < lodCount; l++) {
    r.u16();
    const bitmapCount = r.u16();
    const fgCount = r.u16();
    const bitmaps: LightmapBitmap[] = [];
    for (let i = 0; i < bitmapCount; i++) {
      const kind = r.u8();
      if (kind === 1) {
        const b = r.u8(), g = r.u8(), rr = r.u8();
        r.u8();
        r.skip(12);
        bitmaps.push({ width: 1, height: 1, pixels: new Uint8Array([rr, g, b]) });
      } else if (kind === 0) {
        r.u32();
        const w = r.u32(), h = r.u32();
        bitmaps.push({ width: w, height: h, pixels: data.slice(r.pos, r.pos + w * h * 3) });
        r.skip(w * h * 3);
      } else throw new Error(`lightmap bitmap kind ${kind}`);
    }
    const n = r.u32();
    const uv = r.f32array(n * 2);
    const sourceVertex = new Uint16Array(n);
    const bitmap = new Uint16Array(n);
    for (let i = 0; i < n; i++) {
      sourceVertex[i] = r.u16();
      bitmap[i] = r.u16();
    }
    const indices = r.u16array(r.u32());
    const faceGroupFaces: number[] = [];
    for (let g = 0; g < fgCount; g++) {
      const f = r.u32();
      faceGroupFaces.push(f);
      r.skip(f * 2);
    }
    lods.push({ bitmaps, uv, sourceVertex, bitmap, indices, faceGroupFaces });
  }
  if (r.pos !== data.length) throw new Error(`lightmap: ${data.length - r.pos} bytes left`);
  return { type: "bitmap", lods };
}
