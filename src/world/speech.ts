// Spoken lines: the recording sounds/NNNNNNNN.wav (A0.dta, 22 kHz mono, NNNNNNNN = the textdb id padded to
// 8 digits) and its lip-sync tables/dat/NNNNNNNN.dat (AA.dta).
//   .dat: u32 frame count, u32 1, then per frame (25 fps, i.e. one per 40 ms of the recording) 8 bytes:
//   [0] mouth opening (follows the loudness: 0–20 closed, ~100 talking, 160+ wide), [1]–[5] further
//   smoothly changing channels whose meaning is not known (not used), [6] [7] always 1.
// Heads of the characters have morph targets (4DS SingleMorph "base"): channel 0 = mouth, target 1 = jaw open.
import * as THREE from "three";
import { fetchGameFile } from "./assets.ts";

export const LIP_FPS = 25;

export const lineFile = (id: number) => String(id).padStart(8, "0");

const lips = new Map<number, Promise<Uint8Array | null>>();
/** mouth opening per frame (byte 0 of every lip-sync frame), null when the line has no lip-sync */
export function loadLip(id: number): Promise<Uint8Array | null> {
  let p = lips.get(id);
  if (!p) {
    p = fetchGameFile(`tables/dat/${lineFile(id)}.dat`).then((buf) => {
      if (!buf || buf.byteLength < 8) return null;
      const v = new DataView(buf);
      const n = Math.min(v.getUint32(0, true), Math.floor((buf.byteLength - 8) / 8));
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) out[i] = v.getUint8(8 + i * 8);
      return out;
    });
    lips.set(id, p);
  }
  return p;
}

/** morph weight 0..1 of the open mouth at time t (s) of the line */
export function mouthAt(lip: Uint8Array | null, t: number): number {
  if (!lip?.length || t < 0) return 0;
  const f = t * LIP_FPS;
  const i = Math.floor(f);
  if (i >= lip.length) return 0;
  const a = lip[i];
  const b = i + 1 < lip.length ? lip[i + 1] : 0;
  const v = a + (b - a) * (f - i);
  return THREE.MathUtils.clamp((v - 20) / 190, 0, 1);
}

const buffers = new Map<number, Promise<AudioBuffer | null>>();
export function loadLine(ctx: BaseAudioContext, id: number): Promise<AudioBuffer | null> {
  let p = buffers.get(id);
  if (!p) {
    p = fetchGameFile(`sounds/${lineFile(id)}.wav`)
      .then((data) => (data ? ctx.decodeAudioData(data) : null))
      .catch(() => null);
    buffers.set(id, p);
  }
  return p;
}

export interface SpokenLine {
  /** s: the recording, else the lip-sync, else null (caller estimates from the text) */
  duration: number | null;
  lip: Uint8Array | null;
}

/**
 * A line said by someone standing in the world: positional sound attached to `speaker` (when sound is on),
 * lip-sync data and the length. Resolves once both are loaded.
 */
export async function speak(listener: THREE.AudioListener | null, speaker: THREE.Object3D, id: number, volume: number): Promise<SpokenLine> {
  const [lip, buffer] = await Promise.all([loadLip(id), listener ? loadLine(listener.context, id) : Promise.resolve(null)]);
  if (listener && buffer) {
    const a = new THREE.PositionalAudio(listener);
    a.setDistanceModel("linear");
    a.setRefDistance(3);
    a.setMaxDistance(35);
    a.setBuffer(buffer);
    a.setVolume(volume);
    a.position.set(0, 1.6, 0); // mouth height
    speaker.add(a);
    a.onEnded = () => {
      a.disconnect();
      a.removeFromParent();
    };
    a.play();
  }
  return { duration: buffer?.duration ?? (lip ? lip.length / LIP_FPS : null), lip };
}
