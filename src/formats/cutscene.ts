// Mission cut-scenes: records/*.rep (A7.dta) + diff/*.chg (A5.dta), started from mission scripts by
//   loaddifferences "difXX.chg" / recloadfull "recordXX.rep" / recwaitforend / recunload / cleardifferences
//
// .rep (all little endian):
//   u32 header[9]: [2] actor key bytes, [3] actor count, [5] eye keys, [6] target keys, [8] dialogue section bytes
//   0x60 u32 animation count, 0x68 animations: u32 index + char[48] ("Mise02a_TomZacatek.I3D" → anims/*.5ds)
//   actors × 108 B: char[36] object ("FMVTommyTAXIDRIVER", "FMVtaxi.DOOR0" = frame of an object), char[36] alias,
//     u32 key size by key type 0..3 (humans 8/40/44/56, objects 8/92), u32, u32 duration ms, u32 kind (2 human,
//     1 object), u32 key bytes, u32 key offset
//   actor keys (header[2] bytes): u32 time ms, u32 type, vec3 position, quat w x y z (conjugated like 4DS);
//     humans: u32 flags (low byte = animation index), type 2: u16 animation frame (low 12 bits, 25 fps)
//     objects: position / rotation are local to the parent frame
//   camera eye keys × 64 B, then target keys × 56 B: u32 time, u32, u32 type, vec3 position,
//     vec3 tangent in, vec3 tangent out (Hermite), eye only: f32 roll, f32 fov (rad), 2 × u32
//     type 8 = first key of a shot, 1 = key, 2 = cut, 4 = last key of the shot before the cut
//   u32 0, u32 a, u32 b, u32 c; a bytes (unknown), b/40 commands (u32 time + char[36]: PlayMusic0, …),
//     c/40 sound events (u32 time, u32 0 start / 1 stop, char[32] sound object name)
//   dialogue section (the last header[8] bytes): u32 n1, u32 n2, u32 n3;
//     n1 × 36 B: u32 time ms, u32 speaker, u32 text id (1 = names the speaker: char[24] actor at +12,
//       0 / 0xffffffff = none) – the line is sounds/NNNNNNNN.wav (A0) with lip-sync tables/dat/NNNNNNNN.dat (AA);
//     n2 × 12 B narration: u32 time, u32 length ms, u32 text id;
//     n3 × 44 B held objects: u32 from, u32 to, char[32] hand bone ("fmv_TommyDELNIK.Rhand"), u32 flags
// .chg: u32 0x1e3804d2, u16, then records u16 kind + u32 size (incl. these 6 bytes) + data;
//   kind 100 = new object: u32 type (4 sound, 6 dummy, 9 model), vec3 position, vec3 scale, quat w x y z,
//   string name, string parent ("Primary sector", "FMVtaxi", "FMVtaxi.DOOR0", "FMVEnemy09K.r_hand"),
//   string file (models/*.4ds for .i3d, sounds/*.wav); strings = u32 length + chars.
//   kind 200 = extra data of the previous object, 400 / 500 = other changes (ignored).

export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number]; // w x y z as stored

export interface RepKey {
  t: number;
  type: number;
  pos: Vec3 | null;
  quat: Quat | null;
  /** humans: index into Recording.anims, -1 = none */
  anim: number;
  /** humans: animation frame stored with the key, -1 = not stored */
  frame: number;
}
export interface RepActor {
  name: string;
  alias: string;
  human: boolean;
  duration: number;
  keys: RepKey[];
}
export interface CamKey {
  t: number;
  type: number;
  pos: Vec3;
  tin: Vec3;
  tout: Vec3;
  roll: number;
  fov: number;
}
export interface RepCommand {
  t: number;
  name: string;
}
export interface RepSound {
  t: number;
  stop: boolean;
  name: string;
}
export interface Recording {
  anims: string[];
  actors: RepActor[];
  eye: CamKey[];
  target: CamKey[];
  commands: RepCommand[];
  sounds: RepSound[];
  /** dialogue lines: sounds/NNNNNNNN.wav + tables/dat/NNNNNNNN.dat (lip-sync), subtitle = textdb id */
  dialogue: RepLine[];
  /** off-screen narration: time, length (ms), text id */
  narration: { t: number; duration: number; id: number }[];
  /** objects held by a hand bone between two times (char[32] bone path, flags) */
  holds: { from: number; to: number; frame: string; flags: number }[];
  /** ms */
  duration: number;
}
export interface RepLine {
  t: number;
  /** actor name (as in `actors`), null when the speaker was not named */
  speaker: string | null;
  id: number;
}

function cstr(b: Uint8Array, at: number, max: number): string {
  let s = "";
  for (let i = 0; i < max && at + i < b.length; i++) {
    const c = b[at + i];
    if (!c) break;
    s += String.fromCharCode(c);
  }
  return s;
}

export function parseRep(buf: ArrayBuffer): Recording {
  const b = new Uint8Array(buf);
  const v = new DataView(buf);
  const u32 = (o: number) => v.getUint32(o, true);
  const f32 = (o: number) => v.getFloat32(o, true);
  const vec = (o: number): Vec3 => [f32(o), f32(o + 4), f32(o + 8)];
  const H = Array.from({ length: 9 }, (_, i) => u32(i * 4));
  const animCount = u32(0x60);
  if (animCount > 1000) throw new Error("rep: bad animation count");
  const anims: string[] = [];
  let o = 0x68;
  for (let i = 0; i < animCount; i++, o += 52) anims[u32(o)] = cstr(b, o + 4, 48).replace(/\.i3d$/i, "");
  const actorCount = H[3];
  if (actorCount > 500) throw new Error("rep: bad actor count");
  const raw: { name: string; alias: string; sizes: number[]; duration: number; human: boolean; len: number; off: number }[] = [];
  for (let i = 0; i < actorCount; i++, o += 108) {
    raw.push({
      name: cstr(b, o, 36),
      alias: cstr(b, o + 36, 36),
      sizes: [u32(o + 72), u32(o + 76), u32(o + 80), u32(o + 84)],
      duration: u32(o + 92),
      human: u32(o + 96) === 2,
      len: u32(o + 100),
      off: u32(o + 104),
    });
  }
  const keyBase = o;
  const actors: RepActor[] = raw.map((a) => {
    const keys: RepKey[] = [];
    let k = keyBase + a.off;
    const end = Math.min(keyBase + a.len + a.off, buf.byteLength);
    while (k + 8 <= end) {
      const type = u32(k + 4);
      const size = a.sizes[type];
      if (!size || k + size > end) break;
      const key: RepKey = { t: u32(k), type, pos: null, quat: null, anim: -1, frame: -1 };
      if (size >= 36) {
        key.pos = vec(k + 8);
        key.quat = [f32(k + 20), f32(k + 24), f32(k + 28), f32(k + 32)];
      }
      if (a.human && size >= 40) key.anim = u32(k + 36) & 0xff;
      if (a.human && size >= 44) key.frame = v.getUint16(k + 40, true) & 0x0fff;
      keys.push(key);
      k += size;
    }
    return { name: a.name, alias: a.alias, human: a.human, duration: a.duration, keys };
  });
  o = keyBase + H[2];
  const cam = (count: number, size: number, eye: boolean): CamKey[] => {
    const out: CamKey[] = [];
    for (let i = 0; i < count && o + size <= buf.byteLength; i++, o += size) {
      const type = u32(o + 8);
      if (type > 8) continue; // terminator / padding
      out.push({ t: u32(o), type, pos: vec(o + 12), tin: vec(o + 24), tout: vec(o + 36), roll: eye ? f32(o + 48) : 0, fov: eye ? f32(o + 52) : 0 });
    }
    return out;
  };
  const eye = cam(H[5], 64, true);
  const target = cam(H[6], 56, false);
  const commands: RepCommand[] = [];
  const sounds: RepSound[] = [];
  if (o + 16 <= buf.byteLength) {
    const a = u32(o + 4), cb = u32(o + 8), sb = u32(o + 12);
    o += 16 + a;
    for (let i = 0; i + 40 <= cb && o + 40 <= buf.byteLength; i += 40, o += 40) commands.push({ t: u32(o), name: cstr(b, o + 4, 36) });
    for (let i = 0; i + 40 <= sb && o + 40 <= buf.byteLength; i += 40, o += 40) sounds.push({ t: u32(o), stop: u32(o + 4) === 1, name: cstr(b, o + 8, 32) });
  }
  let duration = 0;
  for (const a of actors) duration = Math.max(duration, a.duration);
  for (const k of [...eye, ...target]) duration = Math.max(duration, k.t);
  for (const c of commands) duration = Math.max(duration, c.t);
  // dialogue section, the last header[8] bytes of the file
  const dialogue: RepLine[] = [];
  const narration: Recording["narration"] = [];
  const holds: Recording["holds"] = [];
  const ds = H[8];
  const d0 = buf.byteLength - ds;
  if (ds >= 12 && d0 >= o) {
    const n1 = u32(d0), n2 = u32(d0 + 4), n3 = u32(d0 + 8);
    if (12 + n1 * 36 + n2 * 12 + n3 * 44 === ds) {
      const speakers = new Map<number, string>();
      for (let i = 0, p = d0 + 12; i < n1; i++, p += 36) {
        const t = u32(p), sp = u32(p + 4), id = u32(p + 8);
        if (id === 1) speakers.set(sp, cstr(b, p + 12, 24));
        else if (id !== 0 && id !== 0xffffffff) dialogue.push({ t, speaker: speakers.get(sp) ?? null, id });
      }
      for (let i = 0, p = d0 + 12 + n1 * 36; i < n2; i++, p += 12) narration.push({ t: u32(p), duration: u32(p + 4), id: u32(p + 8) });
      for (let i = 0, p = d0 + 12 + n1 * 36 + n2 * 12; i < n3; i++, p += 44) holds.push({ from: u32(p), to: u32(p + 4), frame: cstr(b, p + 8, 32), flags: u32(p + 40) });
    }
  }
  return { anims, actors, eye, target, commands, sounds, dialogue, narration, holds, duration };
}

export interface ChgObject {
  type: number;
  name: string;
  parent: string;
  file: string;
  pos: Vec3;
  scale: Vec3;
  quat: Quat;
}

export function parseChg(buf: ArrayBuffer): ChgObject[] {
  const v = new DataView(buf);
  const b = new Uint8Array(buf);
  const out: ChgObject[] = [];
  let o = 6;
  while (o + 6 <= buf.byteLength) {
    const kind = v.getUint16(o, true);
    const size = v.getUint32(o + 2, true);
    if (size < 6 || o + size > buf.byteLength) break;
    if (kind === 100 && size >= 6 + 44) {
      const d = o + 6;
      const f = (k: number) => v.getFloat32(d + 4 + k * 4, true);
      let q = d + 44;
      const strs: string[] = [];
      for (let i = 0; i < 3 && q + 4 <= o + size; i++) {
        const n = v.getUint32(q, true);
        if (n > 256 || q + 4 + n > o + size) break;
        strs.push(cstr(b, q + 4, n));
        q += 4 + n;
      }
      out.push({
        type: v.getUint32(d, true),
        pos: [f(0), f(1), f(2)],
        scale: [f(3), f(4), f(5)],
        quat: [f(6), f(7), f(8), f(9)],
        name: strs[0] ?? "",
        parent: strs[1] ?? "",
        file: strs[2] ?? "",
      });
    }
    o += size;
  }
  return out;
}

/** sound files a .chg creates (for extraction) */
export function chgSoundFiles(objs: ChgObject[]): string[] {
  return objs.filter((x) => x.type === 4 && /\.wav$/i.test(x.file)).map((x) => x.file.toLowerCase());
}

/** cut-scenes a mission script starts: recloadfull + the loaddifferences before it */
export function scriptCutscenes(script: string): { rep: string; chg: string | null }[] {
  const out: { rep: string; chg: string | null }[] = [];
  let chg: string | null = null;
  for (const line of script.split(/\r?\n/)) {
    const l = line.replace(/\/\/.*$/, "").trim();
    let m = /^loaddifferences\s+"([^"]+)"/i.exec(l);
    if (m) chg = /\.chg$/i.test(m[1]) ? m[1] : `${m[1]}.chg`;
    m = /^recloadfull\s+"([^"]+)"/i.exec(l);
    if (m) out.push({ rep: /\.rep$/i.test(m[1]) ? m[1] : `${m[1]}.rep`, chg });
    if (/^cleardifferences/i.test(l)) chg = null;
  }
  return out;
}

/** textdb_*.def: u32 count, u32, then count × (u32 id, u32 offset), zero-terminated cp1250 strings */
export function parseTextDb(buf: ArrayBuffer): Map<number, string> {
  const v = new DataView(buf);
  const n = v.getUint32(0, true);
  const dec = new TextDecoder("windows-1250");
  const b = new Uint8Array(buf);
  const out = new Map<number, string>();
  for (let i = 0; i < n && 8 + i * 8 + 8 <= buf.byteLength; i++) {
    const id = v.getUint32(8 + i * 8, true);
    const off = v.getUint32(12 + i * 8, true);
    if (off >= b.length) continue;
    let e = off;
    while (e < b.length && b[e]) e++;
    out.set(id, dec.decode(b.subarray(off, e)).trim());
  }
  return out;
}
