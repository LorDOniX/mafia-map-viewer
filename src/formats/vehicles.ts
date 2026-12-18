// tables/vehicles.bin (AA.dta): per-vehicle physics + sound setup.
//   u32 version 1, u32 count, then per vehicle u32 size + data (4425 B, police/gang cars 8814 B).
//   data: char name[] at 0 (model = models/<name>00.4ds), f32 mass 0x28, f32 power 0x2c,
//   f32 rpm max 0x34 / limiter 0x38 / idle 0x3c, f32 gear count 0x74.
//   Sounds (char[16] file names at fixed offsets): 0xc8b engine on, 0xc9b off, 0xcab bad start,
//   0xcbb NPC loop (traffic), then engine layers name[16] + 8 × f32
//     (pitch min, pitch max, rpm from %, rpm to %, full volume from %, full volume to %, volume, volume off throttle):
//     5 × 0x31 B at 0xcdb  = under load (throttle)
//     5 × 0x31 B at 0xdd0  = off throttle (engine braking)
//     5 × 0x30 B at 0xec5  = reverse (revers*.wav whine + engine)
//   0xfb5 idle loop name[16] + f32 fade-out rpm % + f32 volume,
//   0xff1 horn, 0x1011 handbrake, 0x1021/0x1031 gear change, 0x1041 tyre slip, 0x1051 brakes,
//   0x1081 glass, 0x1091 crash light ×2, 0x10b6 crash "K" ×2, 0x10db crash medium ×2, 0x1100 crash heavy ×2.
// tables/carindex.def: 164-byte records, char[32] model at 0, char[64] display name at 0x60.

export interface EngineLayer {
  file: string;
  pitch: [number, number];
  /** audible rpm range in % (0–100) */
  range: [number, number];
  /** full volume rpm range in % – fades in from range[0], out towards range[1] */
  full: [number, number];
  volume: number;
  volumeOff: number;
}

export interface VehicleDef {
  name: string;
  mass: number;
  power: number;
  rpmMax: number;
  rpmIdle: number;
  gears: number;
  sounds: {
    on: string;
    off: string;
    npc: string;
    idle: string;
    idleFade: number;
    idleVolume: number;
    load: EngineLayer[];
    coast: EngineLayer[];
    reverse: EngineLayer[];
    horn: string;
    handbrake: string;
    gear: string[];
    slip: string;
    brake: string;
    glass: string;
    crashLight: string[];
    crashMedium: string[];
    crashHeavy: string[];
  };
}

function str(b: Uint8Array, at: number, max = 16): string {
  let s = "";
  for (let i = 0; i < max && at + i < b.length; i++) {
    const c = b[at + i];
    if (!c) break;
    s += String.fromCharCode(c);
  }
  return s.trim();
}
/** sound file name, "" when the slot is empty or garbage */
function wav(b: Uint8Array, at: number): string {
  const s = str(b, at);
  return /^[\w ]+\.wav$/i.test(s) ? s.toLowerCase() : "";
}

function layers(b: Uint8Array, v: DataView, at: number, stride: number): EngineLayer[] {
  const out: EngineLayer[] = [];
  for (let i = 0; i < 5; i++) {
    const o = at + i * stride;
    const file = wav(b, o);
    if (!file) continue;
    const f = (k: number) => v.getFloat32(o + 16 + k * 4, true);
    out.push({ file, pitch: [f(0), f(1)], range: [f(2), f(3)], full: [f(4), f(5)], volume: f(6), volumeOff: f(7) });
  }
  return out;
}

export function parseVehicles(buf: ArrayBuffer): VehicleDef[] {
  const all = new Uint8Array(buf);
  const dv = new DataView(buf);
  const count = dv.getUint32(4, true);
  const out: VehicleDef[] = [];
  let o = 8;
  for (let n = 0; n < count && o + 4 <= buf.byteLength; n++) {
    const size = dv.getUint32(o, true);
    const base = o + 4;
    o = base + size;
    if (size < 0x1120 || o > buf.byteLength) break;
    const b = all.subarray(base, base + size);
    const v = new DataView(buf, base, size);
    const f = (at: number) => v.getFloat32(at, true);
    out.push({
      name: str(b, 0, 32),
      mass: f(0x28),
      power: f(0x2c),
      rpmMax: f(0x34),
      rpmIdle: f(0x3c),
      gears: Math.round(f(0x74)),
      sounds: {
        on: wav(b, 0xc8b),
        off: wav(b, 0xc9b),
        npc: wav(b, 0xcbb),
        idle: wav(b, 0xfb5),
        idleFade: f(0xfc5),
        idleVolume: f(0xfc9),
        load: layers(b, v, 0xcdb, 0x31),
        coast: layers(b, v, 0xdd0, 0x31),
        reverse: layers(b, v, 0xec5, 0x30),
        horn: wav(b, 0xff1),
        handbrake: wav(b, 0x1011),
        gear: [wav(b, 0x1021), wav(b, 0x1031)].filter(Boolean),
        slip: wav(b, 0x1041),
        brake: wav(b, 0x1051),
        glass: wav(b, 0x1081),
        crashLight: [wav(b, 0x1091), wav(b, 0x10a1)].filter(Boolean),
        crashMedium: [wav(b, 0x10db), wav(b, 0x10eb)].filter(Boolean),
        crashHeavy: [wav(b, 0x1100), wav(b, 0x1110), wav(b, 0x10b6), wav(b, 0x10c6)].filter(Boolean),
      },
    });
  }
  return out;
}

/** every sound file the vehicles use (for extraction) */
export function vehicleSoundFiles(defs: VehicleDef[]): Set<string> {
  const s = new Set<string>();
  for (const d of defs) {
    const x = d.sounds;
    for (const f of [x.on, x.off, x.npc, x.idle, x.horn, x.handbrake, x.slip, x.brake, x.glass, ...x.gear, ...x.crashLight, ...x.crashMedium, ...x.crashHeavy])
      if (f) s.add(f);
    for (const l of [...x.load, ...x.coast, ...x.reverse]) s.add(l.file);
  }
  return s;
}

/** model name (lower case) → display name from tables/carindex.def */
export function parseCarIndex(buf: ArrayBuffer): Map<string, string> {
  const b = new Uint8Array(buf);
  const out = new Map<string, string>();
  for (let o = 0; o + 0xa4 <= b.length; o += 0xa4) {
    const model = str(b, o, 32);
    const name = str(b, o + 0x60, 64);
    if (model && name && /^[\w ]+$/.test(model)) out.set(model.toLowerCase(), name);
  }
  return out;
}

/**
 * tables/carcyclopedia.def – the in-game car encyclopedia. 204-byte records (the first is empty, "-"):
 * char[32] id, char[32] model ("fordTrun.I3D"), char[32] simple model ("fordTrunS.i3d"), char[32] name,
 * u32[19]: 13 settings, 5 colour name text ids (textdb 3800…), the specification text id (textdb 6000…,
 * lines separated by "~").
 */
export interface CarCyclopediaEntry {
  name: string;
  colorTexts: number[];
  specText: number;
  /** shadow volume file in models/ ("fordtruns.6ds") */
  shadow: string;
}

/** car id and model base name (lower case: "fordtto", "fordtrun") → entry; the car files are "<id>00.4ds" */
export function parseCarCyclopedia(buf: ArrayBuffer): Map<string, CarCyclopediaEntry> {
  const b = new Uint8Array(buf);
  const v = new DataView(buf);
  const out = new Map<string, CarCyclopediaEntry>();
  for (let o = 0; o + 204 <= b.length; o += 204) {
    const id = str(b, o, 32).toLowerCase();
    const model = str(b, o + 32, 32).replace(/\.i3d$/i, "").toLowerCase();
    if (!id || id === "-") continue;
    const ints = Array.from({ length: 19 }, (_, i) => v.getInt32(o + 128 + i * 4, true));
    const e = { name: str(b, o + 96, 32), colorTexts: ints.slice(13, 18).filter((x) => x > 0), specText: ints[18], shadow: str(b, o + 64, 32).toLowerCase().replace(/\.i3d$/, ".6ds") };
    out.set(id, e);
    if (model && !out.has(model)) out.set(model, e);
  }
  return out;
}
