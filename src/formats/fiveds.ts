// Parser for Mafia 1 .5ds animations (version 20): per-node key frames of rotation, position and scale.
// Layout reference: mkobier/Mafia-5ds Blender importer.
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
