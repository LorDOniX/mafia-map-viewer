// tables/sounds.dat – the game's sound table (id → wav files with their chances, distance, volume) and
// tables/materials.def – the surface materials of tree.klz (byte 3 of a face's properties).
//
// sounds.dat: u32 2, u32 category count (+2), u32 ?, then 26 categories (u32 id + char[32]), u32 ?, u32 sound count,
//   per sound: u32 n + name[n], u32 id, u32 category, u8 file count, u8 parameter blocks,
//   files: u32 n + file[n] + u32 cumulative chance (%), parameter blocks of 36 bytes:
//   u32 ?, f32 near distance, f32 far distance, f32 volume, f32 ?, 3× f32 ?, f32 ?
// materials.def: 368-byte records, char[32] name (Czech: "Asfalt", "Tráva", "Dřevo 30%"…), u32[82];
//   [1] = sound id of a bullet hit (h_*.wav), [7] = bullet hole kind (2 concrete, 3 wood, 4 metal, 5 glass: maps/2dirbet,
//   2dirdre, 2dirple, 2dirsklo), [8] = hit effect (line of effects.txt: 1 hit_stonewall, 29 hit_grass, 43 hit_water…),
//   [68 + n] = sound id of a footstep in shoes f0n (sounds/f0n_*.wav); -1 = none

export interface GameSound {
  id: number;
  name: string;
  files: { file: string; chance: number }[];
  near: number;
  far: number;
  volume: number;
}

export function parseSoundsDat(buf: ArrayBuffer): Map<number, GameSound> {
  const v = new DataView(buf);
  const b = new Uint8Array(buf);
  const str = (o: number, n: number) => new TextDecoder("windows-1250").decode(b.subarray(o, o + n));
  const out = new Map<number, GameSound>();
  let o = 12;
  // categories until the first record that is not a 36-byte (id, name) pair: the name starts printable
  while (o + 36 <= buf.byteLength && b[o + 4] >= 0x20 && b[o + 5] >= 0x20 && v.getUint32(o, true) < 1000) o += 36;
  o += 4;
  const count = v.getUint32(o, true);
  o += 4;
  for (let i = 0; i < count && o + 4 <= buf.byteLength; i++) {
    const nl = v.getUint32(o, true);
    if (nl > 256) break;
    const name = str(o + 4, nl);
    o += 4 + nl;
    const id = v.getUint32(o, true);
    const files = b[o + 8];
    const blocks = b[o + 9];
    o += 10;
    const s: GameSound = { id, name, files: [], near: 2, far: 30, volume: 1 };
    for (let k = 0; k < files; k++) {
      const fl = v.getUint32(o, true);
      s.files.push({ file: str(o + 4, fl), chance: v.getUint32(o + 4 + fl, true) });
      o += 8 + fl;
    }
    if (blocks) {
      s.near = v.getFloat32(o + 4, true);
      s.far = v.getFloat32(o + 8, true);
      s.volume = v.getFloat32(o + 12, true);
    }
    o += 36 * blocks;
    out.set(id, s);
  }
  return out;
}

export interface SurfaceMaterial {
  name: string;
  /** bullet hit: sound id, hole kind, effect id (-1 = none) */
  hit: { sound: number; hole: number; effect: number };
  /** footstep sound id per shoe type f00…f13, -1 = none */
  steps: number[];
}

export function parseMaterialsDef(buf: ArrayBuffer): SurfaceMaterial[] {
  const v = new DataView(buf);
  const b = new Uint8Array(buf);
  const out: SurfaceMaterial[] = [];
  for (let o = 0; o + 368 <= buf.byteLength; o += 368) {
    let e = o;
    while (e < o + 32 && b[e]) e++;
    const steps: number[] = [];
    for (let k = 0; k < 14; k++) steps.push(v.getInt32(o + 32 + (68 + k) * 4, true));
    const f = (k: number) => v.getInt32(o + 32 + k * 4, true);
    out.push({ name: new TextDecoder("windows-1250").decode(b.subarray(o, e)), hit: { sound: f(1), hole: f(7), effect: f(8) }, steps });
  }
  return out;
}

/** a random file of the sound by its cumulative chances */
export function pickSoundFile(s: GameSound): string | null {
  if (!s.files.length) return null;
  const r = Math.random() * (s.files[s.files.length - 1].chance || 100);
  return (s.files.find((f) => r < f.chance) ?? s.files[s.files.length - 1]).file;
}
