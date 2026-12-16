// Parser for Mafia 1 .5ds animations (version 20): per-node key frames of rotation, position and scale.
// Layout reference: mkobier/Mafia-5ds Blender importer. Version 4 (racek, 9svicen2) reverse-engineered here.
import { BinaryReader } from "./binary.ts";

export interface Track<T> {
  frames: Uint16Array;
  values: T[];
}

export interface AnimNode {
  name: string;
  /** quaternions as stored: w x y z (same convention as 4DS frames → conjugate for three.js) */
  rotation?: Track<[number, number, number, number]>;
  position?: Track<[number, number, number]>;
  scale?: Track<[number, number, number]>;
}

export interface Anim5DS {
  frameCount: number;
  nodes: AnimNode[];
}

const HEADER = 18;

export function parse5DS(buffer: ArrayBuffer): Anim5DS {
  const r = new BinaryReader(buffer);
  if (r.u32() !== 0x00534435) throw new Error("Not a 5DS file");
  const version = r.u16();
  if (version === 4) return parseV4(r, buffer.byteLength);
  if (version !== 20) throw new Error(`Unsupported 5DS version ${version}`);
  r.skip(8 + 4); // FILETIME, data size
  const nodeCount = r.u16();
  const frameCount = r.u16() + 1;
  const table: [number, number][] = [];
  for (let i = 0; i < nodeCount; i++) table.push([r.u32(), r.u32()]);
  const bytes = new Uint8Array(buffer);
  const nodes: AnimNode[] = [];
  for (const [nameOff, dataOff] of table) {
    let end = HEADER + nameOff;
    while (bytes[end] !== 0 && end < bytes.length) end++;
    const name = String.fromCharCode(...bytes.subarray(HEADER + nameOff, end));
    const node: AnimNode = { name };
    r.pos = HEADER + dataOff;
    const flags = r.u32();
    const keys = () => {
      const n = r.u16();
      const frames = r.u16array(n);
      if ((n & 1) === 0) r.skip(2);
      return { n, frames };
    };
    if (flags & 4) {
      const { n, frames } = keys();
      const values: [number, number, number, number][] = [];
      for (let i = 0; i < n; i++) values.push([r.f32(), r.f32(), r.f32(), r.f32()]);
      node.rotation = { frames, values };
    }
    if (flags & 2) {
      const { n, frames } = keys();
      const values: [number, number, number][] = [];
      for (let i = 0; i < n; i++) values.push([r.f32(), r.f32(), r.f32()]);
      node.position = { frames, values };
    }
    if (flags & 8) {
      const { n, frames } = keys();
      const values: [number, number, number][] = [];
      for (let i = 0; i < n; i++) values.push([r.f32(), r.f32(), r.f32()]);
      node.scale = { frames, values };
    }
    nodes.push(node);
  }
  return { frameCount, nodes };
}

/**
 * Old version 4 (only models/racek.5ds and 9svicen2.5ds, plus four empty mission scene.5ds): after the
 * FILETIME a chain of nodes, each preceded by u32 frames, f32 (?) and u32 "another node follows"; a node is
 * name\0, u8 flags, then per flag a track: 1 rotation = u16 n × (f32 axis xyz, f32 angle, u32 frame) with
 * 3ds-style keys relative to the previous one; 2 scale = u16 n × (u16 frame, vec3) followed by nothing.
 * Other flags were never seen → give up.
 */
function parseV4(r: BinaryReader, size: number): Anim5DS {
  r.skip(8);
  const nodes: AnimNode[] = [];
  let frameCount = 1;
  for (;;) {
    if (r.pos + 12 > size) break;
    frameCount = Math.max(frameCount, r.u32() + 1);
    r.f32();
    if (!r.u32()) break;
    let name = "";
    for (let c = r.u8(); c; c = r.u8()) name += String.fromCharCode(c);
    const flags = r.u8();
    if (flags & ~3) throw new Error(`Unknown 5DS v4 track flags ${flags}`);
    const node: AnimNode = { name };
    if (flags & 1) {
      const n = r.u16();
      const frames = new Uint16Array(n);
      const values: [number, number, number, number][] = [];
      const acc = new Float64Array([0, 0, 0, 1]); // x y z w
      for (let i = 0; i < n; i++) {
        const ax = r.f32(), ay = r.f32(), az = r.f32(), angle = r.f32();
        frames[i] = r.u32();
        const len = Math.hypot(ax, ay, az) || 1, s = Math.sin(angle / 2) / len, c = Math.cos(angle / 2);
        const [bx, by, bz, bw] = [ax * s, ay * s, az * s, c];
        const [x, y, z, w] = acc; // acc = delta · acc
        acc[0] = bw * x + bx * w + by * z - bz * y;
        acc[1] = bw * y - bx * z + by * w + bz * x;
        acc[2] = bw * z + bx * y - by * x + bz * w;
        acc[3] = bw * w - bx * x - by * y - bz * z;
        values.push([acc[3], -acc[0], -acc[1], -acc[2]]); // stored convention (conjugated)
      }
      node.rotation = { frames, values };
    }
    if (flags & 2) {
      const n = r.u16();
      const frames = new Uint16Array(n);
      const values: [number, number, number][] = [];
      for (let i = 0; i < n; i++) {
        frames[i] = r.u16();
        values.push([r.f32(), r.f32(), r.f32()]);
      }
      node.scale = { frames, values };
    }
    nodes.push(node);
  }
  return { frameCount, nodes };
}
