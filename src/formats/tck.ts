// Parser for Mafia 1 anims/*.tck – the root-motion track that goes with a .5ds of the same name.
// The .5ds animates the body in place; the .tck says how far the character itself walks and turns
// meanwhile (in the actor's own space, +z = forward), sampled every `step` ms. The game moves the actor
// by it – e.g. a cut-scene key stays where a walk started and the track carries the person up the stairs.
// Reverse-engineered on the 293 files in A4.dta (verified against record03b: start key + track end lands
// within a few cm of the next key):
//   version 4 (283 files): u32 4, vec3 blend-node position at start, vec3 at end, u32 duration ms,
//                          u32 step ms (20 or 40), u32 n, n × vec3 position,
//                          u32 m (0 or n), m × vec3 heading (unit, y = 0)
//                          – some files carry leftover bytes after that, which the game ignores
//   version 2 (5 files):   u32 2, f32 ?, u32 duration, u32 step, u32 n, n × vec3, u32 m, m × vec3
//   oldest (5 "x …" files): u32 duration, u32 step, u32 n, n × vec3
import { BinaryReader } from "./binary.ts";

export interface RootTrack {
  /** ms */
  duration: number;
  /** ms between samples */
  step: number;
  /** n × (x, y, z) */
  positions: Float32Array;
  /** n × (x, z) heading, or null when the track does not turn */
  headings: Float32Array | null;
}

export function parseTck(buffer: ArrayBuffer): RootTrack {
  const r = new BinaryReader(buffer);
  const first = r.u32();
  let duration: number;
  if (first === 4) {
    r.skip(24);
    duration = r.u32();
  } else if (first === 2) {
    r.skip(4);
    duration = r.u32();
  } else duration = first;
  const step = r.u32();
  const n = r.u32();
  if (!step || n * 12 + r.pos > buffer.byteLength) throw new Error("Bad .tck header");
  const positions = new Float32Array(n * 3);
  for (let i = 0; i < n * 3; i++) positions[i] = r.f32();
  let headings: Float32Array | null = null;
  if (first !== 4 && first !== 2) return { duration, step, positions, headings };
  const m = r.u32();
  if (m === n && n > 0 && r.pos + m * 12 <= buffer.byteLength) {
    headings = new Float32Array(m * 2);
    for (let i = 0; i < m; i++) {
      headings[i * 2] = r.f32();
      r.skip(4);
      headings[i * 2 + 1] = r.f32();
    }
  }
  return { duration, step, positions, headings };
}

/** position and turn angle (rad, about +y) at time ms, both relative to the first sample */
export function trackAt(t: RootTrack, ms: number, out = { x: 0, y: 0, z: 0, yaw: 0 }) {
  const p = t.positions;
  const n = p.length / 3;
  if (!n) {
    out.x = out.y = out.z = out.yaw = 0;
    return out;
  }
  const f = Math.max(0, Math.min(n - 1, ms / t.step));
  const j = Math.floor(f);
  const k = Math.min(n - 1, j + 1);
  const u = f - j;
  out.x = p[j * 3] + (p[k * 3] - p[j * 3]) * u - p[0];
  out.y = p[j * 3 + 1] + (p[k * 3 + 1] - p[j * 3 + 1]) * u - p[1];
  out.z = p[j * 3 + 2] + (p[k * 3 + 2] - p[j * 3 + 2]) * u - p[2];
  out.yaw = 0;
  const h = t.headings;
  if (h) {
    const hx = h[j * 2] + (h[k * 2] - h[j * 2]) * u;
    const hz = h[j * 2 + 1] + (h[k * 2 + 1] - h[j * 2 + 1]) * u;
    let d = Math.atan2(hx, hz) - Math.atan2(h[0], h[1]);
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    out.yaw = d;
  }
  return out;
}
