// check.bin (AI waypoint graph), road.bin (car crossroads + waypoints) and tree.klz (static collisions).
// Layouts from the mafia-formats 010 templates (hdmaster, RoadTrain).
import { BinaryReader } from "./binary.ts";

type Vec3 = [number, number, number];

export interface CheckPoint {
  position: Vec3;
  type: number;
  id: number;
  areaSize: number;
  links: { target: number; type: number }[];
}

export function parseCheckBin(buffer: ArrayBuffer): CheckPoint[] {
  const r = new BinaryReader(buffer);
  r.u32(); // magic
  const n = r.u32();
  const points: CheckPoint[] = [];
  const linkCounts: number[] = [];
  for (let i = 0; i < n; i++) {
    const position = r.vec3();
    const type = r.u16();
    const id = r.u16();
    const areaSize = r.u16();
    r.skip(10);
    const enter = r.u8();
    r.u8(); // exit links (same count)
    points.push({ position, type, id, areaSize, links: [] });
    linkCounts.push(enter);
  }
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < linkCounts[i]; k++) {
      if (r.pos + 8 > r.length) break;
      const target = r.u16();
      const type = r.u16();
      r.skip(4);
      points[i].links.push({ target, type });
    }
  }
  return points;
}

export interface RoadData {
  crossroads: {
    position: Vec3;
    semaphore: number;
    speed: number;
    /** up to 4 roads leaving the crossroad: neighbouring crossroad index + length */
    arms: { target: number; length: number }[];
  }[];
  /** road centre lines between crossroads; prev / next: waypoint index | 0x8000, or a crossroad index */
  waypoints: { position: Vec3; speed: number; prev: number; next: number }[];
}

export function parseRoadBin(buffer: ArrayBuffer): RoadData {
  const r = new BinaryReader(buffer);
  r.u32();
  const nc = r.u32();
  const crossroads: RoadData["crossroads"] = [];
  for (let i = 0; i < nc; i++) {
    const position = r.vec3();
    const semaphore = r.u8();
    r.skip(3);
    const speed = r.f32();
    r.skip(8);
    // 4 arms × 13 u32: u16 target (0xffff = none) + pad, f32 length, f32 direction, lane setup …
    const arms: { target: number; length: number }[] = [];
    for (let a = 0; a < 4; a++) {
      const start = r.pos;
      const target = r.u16();
      r.skip(2);
      const length = r.f32();
      if (target !== 0xffff && target < nc) arms.push({ target, length });
      r.pos = start + 52;
    }
    crossroads.push({ position, semaphore, speed, arms });
  }
  const nw = r.u32();
  const waypoints: RoadData["waypoints"] = [];
  for (let i = 0; i < nw && r.pos + 24 <= r.length; i++) {
    const position = r.vec3();
    const speed = r.f32();
    const prev = r.u16();
    const next = r.u16();
    r.skip(4);
    waypoints.push({ position, speed, prev, next });
  }
  return { crossroads, waypoints };
}

export interface CollisionData {
  links: string[];
  /** triangles: link index + vertex index per corner (vertices live in the linked mesh) */
  /** props = u32 of (type, material, flags, sort info) bytes, little endian */
  faces: { link: number; v: [number, number, number]; props: number }[];
  aabbs: { link: number; min: Vec3; max: Vec3; props: number }[];
  /** oriented boxes (OBB and XTOBB): local extents + 4x4 transform (column-major as stored) */
  obbs: { link: number; min: Vec3; max: Vec3; transform: Float32Array; props: number }[];
  spheres: { link: number; position: Vec3; radius: number; props: number }[];
  cylinders: { link: number; position: [number, number]; radius: number; props: number }[];
}

export function parseKlz(buffer: ArrayBuffer): CollisionData {
  const r = new BinaryReader(buffer);
  if (r.str(4) !== "GifC") throw new Error("Not a tree.klz file");
  const version = r.u32();
  if (version !== 5) throw new Error(`Unsupported klz version ${version}`);
  const gridOffset = r.u32();
  const numLinks = r.u32();
  r.skip(8);
  const linkOffsets: number[] = [];
  for (let i = 0; i < numLinks; i++) linkOffsets.push(r.u32());
  const links: string[] = [];
  for (const off of linkOffsets) {
    r.pos = off;
    r.u32(); // type
    links.push(r.strz());
  }

  r.pos = gridOffset;
  r.skip(16); // min/max x/y
  r.skip(8); // cell sizes
  const width = r.u32();
  const length = r.u32();
  r.skip(4 + 12);
  const numFaces = r.u32();
  r.skip(4);
  const numXTOBBs = r.u32();
  r.skip(4);
  const numAABBs = r.u32();
  r.skip(4);
  const numSpheres = r.u32();
  r.skip(4);
  const numOBBs = r.u32();
  r.skip(4);
  const numCylinders = r.u32();
  r.skip(4);
  r.skip(8);
  r.skip((width + 1) * 4 + (length + 1) * 4);
  r.skip(4);

  const out: CollisionData = { links, faces: [], aabbs: [], obbs: [], spheres: [], cylinders: [] };
  let props = 0;
  const volLink = () => {
    props = r.u32(); // type, material, flags, sort info (u8 each)
    return r.u32();
  };
  for (let i = 0; i < numFaces; i++) {
    const fprops = r.u32();
    const a = r.u16();
    const la = r.u16();
    const b = r.u16();
    r.u16();
    const c = r.u16();
    r.u16();
    r.skip(16);
    out.faces.push({ link: la, v: [a, b, c], props: fprops });
  }
  for (let i = 0; i < numAABBs; i++) {
    const link = volLink();
    out.aabbs.push({ link, min: r.vec3(), max: r.vec3(), props });
  }
  for (let i = 0; i < numXTOBBs; i++) {
    const link = volLink();
    r.skip(24); // world AABB
    const min = r.vec3();
    const max = r.vec3();
    const transform = r.f32array(16);
    r.skip(64);
    out.obbs.push({ link, min, max, transform, props });
  }
  for (let i = 0; i < numCylinders; i++) {
    const link = volLink();
    out.cylinders.push({ link, position: r.vec2(), radius: r.f32(), props });
  }
  for (let i = 0; i < numOBBs; i++) {
    const link = volLink();
    const min = r.vec3();
    const max = r.vec3();
    const transform = r.f32array(16);
    r.skip(64);
    out.obbs.push({ link, min, max, transform, props });
  }
  for (let i = 0; i < numSpheres; i++) {
    const link = volLink();
    out.spheres.push({ link, position: r.vec3(), radius: r.f32(), props });
  }
  return out;
}
