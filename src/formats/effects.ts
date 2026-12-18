// Mission effects: missions/*/effects.bin (A1.dta) – particle effects the mission places at start
// (chimney smoke at Salieri's bar, a fire in a barrel, the steamer's smoke, the villa's fountain…).
//   chunks u16 kind + u32 size (incl. the 6-byte header), like .chg:
//   100  container (may hold the others, or be just an empty 6-byte header)
//   1000 placed effect: 4×4 matrix (row-major, translation in the last row; mission space) + u32 effect id
//   1001 name of the object the previous effect belongs to ("firebarel")
// Effect ids are the lines of tables/effects.txt ("6 - Fire", "38 - smoke_saliery") = the order of the
// effects in tables/effects.tbl (parseEffectsTbl below).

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

// ---------------- tables/effects.tbl: the particle setup of every effect ----------------
// Same chunk tree (u16 kind + u32 size incl. header). Meaning derived from the data (no reference exists):
//   100 (0x64) effect: 103 name, 104 model "smoke_particle.I3D" (= models/*.4ds with the particle quads),
//                      106 6 floats (always 0), 110 2 bytes [one-shot, 1], then 101 emitters
//   101 (0x65) emitter: 103 name, 105 frame (quad) in the model, 106 20 floats:
//        0-2 offset, 3-5 offset spread (±, box), 6-7 particles at the start ± spread (1 flash, 3 sparks), 8 size,
//        9 size spread, 10 alpha, 11 alpha spread,
//        12 particles per second, 13 delay ms, 14 emission time ms (0 = endless), 15-18 ?, 19 flags
//                      107 velocity xyz + spread xyz (effect space, m/s), 108 scale xyz + spread, 109 u32 ?,
//                      then 102 keyframes the particle goes through one after another
//   102 (0x66) keyframe: 106 17 floats + u32 flags: 0-7 ? (0-2 are not a velocity: smoke has 0,-15,0),
//        8 spin (rad/s), 9 duration ms (u32), 10 ?, 11 size, 12 size spread, 13 alpha, 14-16 ?, 17 flags (bit 1 = gravity)
//                      107 gravity (9.8), 108 scale xyz + spread
// Particle life = sum of keyframe durations; size, alpha go linearly from the emitter's values through them.

export interface ParticleKey {
  /** seconds */
  duration: number;
  size: number;
  sizeSpread: number;
  alpha: number;
  spin: number;
  /** m/s² while in this keyframe, 0 = none */
  gravity: number;
}

export interface ParticleEmitter {
  name: string;
  /** frame of the effect model with the particle quad */
  mesh: string;
  offset: [number, number, number];
  offsetSpread: [number, number, number];
  velocity: [number, number, number];
  velocitySpread: [number, number, number];
  size: number;
  sizeSpread: number;
  alpha: number;
  alphaSpread: number;
  /** particles at the start (one-off effects: 1 flash, 3 sparks…) ± spread */
  burst: number;
  burstSpread: number;
  /** particles per second */
  rate: number;
  /** seconds */
  delay: number;
  /** seconds, 0 = endless */
  emitTime: number;
  keys: ParticleKey[];
}

export interface EffectDef {
  name: string;
  /** model file name in models/ (".4ds") */
  model: string;
  oneShot: boolean;
  emitters: ParticleEmitter[];
}

export function parseEffectsTbl(buf: ArrayBuffer): EffectDef[] {
  const v = new DataView(buf);
  const b = new Uint8Array(buf);
  const str = (o: number, end: number) => {
    let e = o;
    while (e < end && b[e]) e++;
    return new TextDecoder("windows-1250").decode(b.subarray(o, e));
  };
  const floats = (o: number, n: number) => Array.from({ length: n }, (_, i) => v.getFloat32(o + i * 4, true));
  const v3 = (a: number[], i: number): [number, number, number] => [a[i], a[i + 1], a[i + 2]];
  const children = (o: number, end: number, fn: (kind: number, d: number, end: number) => void) => {
    while (o + 6 <= end) {
      const kind = v.getUint16(o, true);
      const size = v.getUint32(o + 2, true);
      if (size < 6 || o + size > end) return;
      fn(kind, o + 6, o + size);
      o += size;
    }
  };
  const out: EffectDef[] = [];
  children(0, buf.byteLength, (kind, d, end) => {
    if (kind !== 0x64) return;
    const fx: EffectDef = { name: "", model: "", oneShot: false, emitters: [] };
    children(d, end, (k, d, end) => {
      if (k === 0x67) fx.name = str(d, end);
      else if (k === 0x68) fx.model = str(d, end).replace(/\.i3d$/i, ".4ds");
      else if (k === 0x6e) fx.oneShot = b[d] === 1;
      else if (k === 0x65) {
        let p: number[] = [];
        let vel = [0, 0, 0, 0, 0, 0];
        const em: ParticleEmitter = { name: "", mesh: "", offset: [0, 0, 0], offsetSpread: [0, 0, 0], velocity: [0, 0, 0], velocitySpread: [0, 0, 0], size: 1, sizeSpread: 0, alpha: 1, alphaSpread: 0, burst: 0, burstSpread: 0, rate: 0, delay: 0, emitTime: 0, keys: [] };
        children(d, end, (k, d, end) => {
          if (k === 0x67) em.name = str(d, end);
          else if (k === 0x69) em.mesh = str(d, end);
          else if (k === 0x6a && end - d >= 80) p = floats(d, 20);
          else if (k === 0x6b && end - d >= 24) vel = floats(d, 6);
          else if (k === 0x66) {
            let q: number[] = [];
            let g = 0;
            let kd = 0;
            children(d, end, (k, d, end) => {
              if (k === 0x6a && end - d >= 72) {
                q = floats(d, 17).concat(v.getUint32(d + 68, true));
                kd = d;
              } else if (k === 0x6b && end - d >= 4) g = v.getFloat32(d, true);
            });
            if (q.length) em.keys.push({ duration: v.getUint32(kd + 36, true) / 1000, size: q[11], sizeSpread: q[12], alpha: q[13], spin: q[8], gravity: q[17] & 2 ? g : 0 });
          }
        });
        if (!p.length) return;
        em.offset = v3(p, 0);
        em.offsetSpread = v3(p, 3);
        em.burst = p[6];
        em.burstSpread = p[7];
        em.size = p[8];
        em.sizeSpread = p[9];
        em.alpha = p[10];
        em.alphaSpread = p[11];
        em.rate = p[12];
        em.delay = p[13] / 1000;
        em.emitTime = p[14] / 1000;
        em.velocity = v3(vel, 0);
        em.velocitySpread = v3(vel, 3);
        fx.emitters.push(em);
      }
    });
    out.push(fx);
  });
  return out;
}
