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
  light?: {
    type: number;
    color: Vec3;
    power: number;
    near: number;
    far: number;
    angle: number;
  };
}

export interface Scene2 {
  viewDistance?: number;
  fov?: number;
  clipping?: [number, number];
  objects: SceneObject[];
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
      case 0x4020: {
        // parent: nested object chunk containing the name
        for (const pp of chunks(r, p.start, p.end)) {
          r.pos = pp.start;
          if (pp.id === 0x0010) o.parent = r.strz();
        }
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
