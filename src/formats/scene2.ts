// Parser for Mafia 1 mission files: scene2.bin (objects, lights, …) and cache.bin (static city instances).
// Both use nested chunks: u16 id, u32 size (size includes the 6-byte header).
import { BinaryReader } from "./binary.ts";

type Vec3 = [number, number, number];
type Quat = [number, number, number, number];

export const ObjectType = {
  None: 0,
  Light: 2,
  Camera: 3,
  Sound: 4,
  Model: 9,
  SoundSector: 14,
  Occluder: 12,
  Sector: 0x99,
  Lightmap: 0x9a,
  Script: 0x9b,
} as const;

export const LightType = {
  Point: 1,
  Spot: 2,
  Directional: 3,
  Ambient: 4,
  Fog: 5,
  PointAmbient: 6,
  LayeredFog: 8,
} as const;

export interface SceneObject {
  name: string;
  type: number; // ObjectType, 0 = patch of an existing frame (e.g. in scene.4ds)
  specialType?: number;
  /** raw special-object payload (chunk 0xae24), e.g. traffic / pedestrian setup */
  specialData?: Uint8Array;
  model?: string;
  parent?: string;
  position?: Vec3;
  rotation?: Quat;
  scale?: Vec3;
  worldPosition?: Vec3;
  hidden?: boolean;
  /** raw lightmap data (chunk 0x40a0), see lightmap.ts */
  lightmap?: Uint8Array;
  /** sound source (chunk 0x4060) */
  sound?: SceneSound;
  /** closed volume of a "sound sector" object (type 14, chunk 0xb151): points in object space */
  volumePoints?: Float32Array;
  light?: {
    type: number;
    color: Vec3;
    power: number;
    near: number;
    far: number;
    angle: number;
  };
}

export const SoundKind = { Point: 1, Cone: 2, Ambient: 3 } as const;

export interface SceneSound {
  /** file in sounds/ */
  file: string;
  /** SoundKind: 1 point, 2 directional cone, 3 ambient (non-positional, inside `sector`) */
  kind: number;
  volume: number;
  /** cone inner / outer angle (radians, full angle), used by kind 2 */
  cone: [number, number];
  /** full volume up to [0], silent beyond [1] (metres); [2], [3] unknown fall-off factors */
  radius: [number, number, number, number];
  loop: boolean;
  /** chunk 0x4067 – present on everything that plays without a script */
  autoplay: boolean;
  pitch: number;
  /** "sound sector" volume (scene2 object of type 14) the sound is limited to */
  sector?: string;
}

/**
 * Rain (chunk 0xaef0, only the four mise09-* maps): 14 pairs u32 key + u32/f32 value.
 * Meaning of the keys is inferred from the values: 0 on, 3 drop colour RGBA, 5 radius around the camera,
 * 6 drop length, 7 drop width, 8 fall speed, 9 height, 10 drop count, 11-13 fall direction.
 */
export interface SceneRain {
  enabled: boolean;
  /** 0..1 RGBA */
  color: [number, number, number, number];
  color2: [number, number, number, number];
  radius: number;
  length: number;
  width: number;
  speed: number;
  height: number;
  count: number;
  direction: Vec3;
  /** raw values by key (u32 bits) */
  raw: Map<number, number>;
  /** frames of scene.4ds where it does not rain (chunk 0xaef1, "sem_neprsi01" – dummies with a box) */
  shelters: string[];
}

export interface Scene2 {
  viewDistance?: number;
  fov?: number;
  clipping?: [number, number];
  objects: SceneObject[];
  rain?: SceneRain;
}

function readRain(r: BinaryReader, c: Chunk): SceneRain {
  const raw = new Map<number, number>();
  while (r.pos + 8 <= c.end) {
    const k = r.u32();
    raw.set(k, r.u32() >>> 0);
  }
  const fb = new DataView(new ArrayBuffer(4));
  const f = (k: number, d: number) => {
    const v = raw.get(k);
    if (v === undefined) return d;
    fb.setUint32(0, v, true);
    return fb.getFloat32(0, true);
  };
  const rgba = (k: number): [number, number, number, number] => {
    const v = raw.get(k) ?? 0;
    return [(v & 0xff) / 255, ((v >>> 8) & 0xff) / 255, ((v >>> 16) & 0xff) / 255, ((v >>> 24) & 0xff) / 255];
  };
  return {
    enabled: (raw.get(0) ?? 0) !== 0,
    color: rgba(3),
    color2: rgba(4),
    radius: f(5, 25),
    length: f(6, 1),
    width: f(7, 0.05),
    speed: f(8, 20),
    height: f(9, 12),
    count: raw.get(10) ?? 3000,
    direction: [f(11, 0), f(12, -1), f(13, 0)],
    raw,
    shelters: [],
  };
}

interface Chunk {
  id: number;
  start: number; // data start
  end: number;
}

function* chunks(r: BinaryReader, start: number, end: number): Generator<Chunk> {
  let p = start;
  while (p + 6 <= end) {
    r.pos = p;
    const id = r.u16();
    const size = r.u32();
    if (size < 6) break;
    yield { id, start: p + 6, end: Math.min(p + size, end) };
    p += size;
  }
}

function readObject(r: BinaryReader, c: Chunk): SceneObject {
  const o: SceneObject = { name: "", type: 0 };
  for (const p of chunks(r, c.start, c.end)) {
    r.pos = p.start;
    switch (p.id) {
      case 0x0010: // name
      case 0xae23:
        o.name = r.strz();
        break;
      case 0x4011:
        o.type = r.u32();
        break;
      case 0xae22:
        o.specialType = r.u32();
        break;
      case 0xae24:
        o.specialData = r.bytes.slice(p.start, p.end);
        break;
      case 0x2012:
        o.model = r.strz().toLowerCase().replace(/\.i3d$/, ".4ds");
        break;
      case 0x0020:
        o.position = r.vec3();
        break;
      case 0x0022:
        o.rotation = r.quatWXYZ();
        break;
      case 0x002c:
        o.worldPosition = r.vec3();
        break;
      case 0x002d:
        o.scale = r.vec3();
        break;
      case 0x4033:
        o.hidden = true;
        break;
      case 0x40a0:
        o.lightmap = r.bytes.slice(p.start, p.end);
        break;
      case 0x4020: {
        // parent: nested object chunk containing the name
        for (const pp of chunks(r, p.start, p.end)) {
          r.pos = pp.start;
          if (pp.id === 0x0010) o.parent = r.strz();
        }
        break;
      }
      case 0x4060: {
        const snd: SceneSound = { file: "", kind: 1, volume: 1, cone: [0, 0], radius: [1, 10, 0, 0], loop: false, autoplay: false, pitch: 1 };
        for (const sp of chunks(r, p.start, p.end)) {
          r.pos = sp.start;
          switch (sp.id) {
            case 0x0010:
              snd.file = r.strz().toLowerCase();
              break;
            case 0x4061:
              snd.kind = r.u32();
              break;
            case 0x4062:
              snd.volume = r.f32();
              break;
            case 0x4064:
              snd.cone = [r.f32(), r.f32()];
              break;
            case 0x4068:
              snd.radius = [r.f32(), r.f32(), r.f32(), r.f32()];
              break;
            case 0x4066:
              snd.loop = true;
              break;
            case 0x4067:
              snd.autoplay = true;
              break;
            case 0xb800:
              snd.pitch = r.f32();
              break;
            case 0xb201:
              snd.sector = r.strz();
              break;
          }
        }
        o.sound = snd;
        break;
      }
      case 0xb151: {
        const n = r.u32();
        if (n > 0 && n < 4096 && p.start + 4 + n * 12 <= p.end) o.volumePoints = r.f32array(n * 3);
        break;
      }
      case 0x4040: {
        const light = { type: 0, color: [1, 1, 1] as Vec3, power: 1, near: 0, far: 0, angle: 0 };
        for (const lp of chunks(r, p.start, p.end)) {
          r.pos = lp.start;
          switch (lp.id) {
            case 0x4041:
              light.type = r.i32();
              break;
            case 0x0026:
              light.color = r.vec3();
              break;
            case 0x4042:
              light.power = r.f32();
              break;
            case 0x4043:
              r.f32();
              light.angle = r.f32();
              break;
            case 0x4044:
              light.near = r.f32();
              light.far = r.f32();
              break;
          }
        }
        o.light = light;
        break;
      }
    }
  }
  return o;
}

export function parseScene2(buffer: ArrayBuffer): Scene2 {
  const r = new BinaryReader(buffer);
  const scene: Scene2 = { objects: [] };
  const root = r.u16();
  const size = r.u32();
  if (root !== 0x4c53) throw new Error("Not a scene2.bin file");
  const byName = new Map<string, SceneObject>();

  const walk = (start: number, end: number) => {
    for (const c of chunks(r, start, end)) {
      r.pos = c.start;
      switch (c.id) {
        case 0x4000: // world
        case 0xae20: // special world (extra data for objects)
          walk(c.start, c.end);
          break;
        case 0x3010:
          scene.fov = r.f32();
          break;
        case 0x3011:
          scene.viewDistance = r.f32();
          break;
        case 0x3211:
          scene.clipping = r.vec2();
          break;
        case 0xaef0:
          scene.rain = { ...readRain(r, c), shelters: scene.rain?.shelters ?? [] };
          break;
        case 0xaef1: {
          // u32 count, then u32 length (incl. the 0) + name
          const n = r.u32();
          const names: string[] = [];
          for (let i = 0; i < n && r.pos + 4 <= c.end; i++) {
            const len = r.u32();
            names.push(r.str(len).replace(/\0.*$/s, ""));
          }
          if (scene.rain) scene.rain.shelters = names;
          else scene.rain = { ...readRain(r, { id: 0, start: c.end, end: c.end }), enabled: false, shelters: names };
          break;
        }
        case 0x4010: {
          const o = readObject(r, c);
          scene.objects.push(o);
          if (o.name) byName.set(o.name, o);
          break;
        }
        case 0xae21: {
          const o = readObject(r, c);
          const existing = byName.get(o.name);
          if (existing) {
            existing.specialType = o.specialType;
            existing.specialData = o.specialData;
          } else if (o.name) {
            // special data for a frame of scene.4ds (doors, railway gates …) – keep it as its own entry
            scene.objects.push(o);
            byName.set(o.name, o);
          }
          break;
        }
      }
    }
  };
  walk(6, Math.min(size, r.length));
  return scene;
}

export interface CacheInstance {
  model: string;
  position: Vec3;
  rotation: Quat;
  scale: Vec3;
}

export interface CacheObject {
  name: string;
  instances: CacheInstance[];
}

/** cache.bin: list of static "city blocks", each with model instances (world space). */
export function parseCacheBin(buffer: ArrayBuffer): CacheObject[] {
  const r = new BinaryReader(buffer);
  const out: CacheObject[] = [];
  r.u16();
  const size = r.u32();
  r.u32(); // version
  for (const c of chunks(r, 10, Math.min(size, r.length))) {
    r.pos = c.start;
    const name = r.str32();
    r.skip(0x4c); // bounds
    const obj: CacheObject = { name, instances: [] };
    for (const ic of chunks(r, r.pos, c.end)) {
      r.pos = ic.start;
      const model = r.str32().toLowerCase().replace(/\.i3d$/, ".4ds");
      const position = r.vec3();
      const rotation = r.quatWXYZ();
      const scale = r.vec3();
      obj.instances.push({ model, position, rotation, scale });
    }
    out.push(obj);
  }
  return out;
}
