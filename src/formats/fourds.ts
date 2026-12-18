// Parser for Mafia 1 .4ds models (format version 29).
// Structure reference: hdmaster/RoadTrain 010 templates (mafia-formats), pudingus Max4dsTools.
import { BinaryReader } from "./binary.ts";

export const MtlFlag = {
  DiffuseTex: 1 << 18,
  EnvTex: 1 << 19,
  ImageAlpha: 1 << 24,
  OpacityTexAnim: 1 << 25,
  DiffuseTexAnim: 1 << 26,
  Colored: 1 << 27,
  DoubleSided: 1 << 28,
  ColorKey: 1 << 29,
  OpacityTex: 1 << 30,
  Additive: 0x80000000,
} as const;

export const FrameType = {
  Visual: 1,
  Light: 2,
  Camera: 3,
  Sound: 4,
  Sector: 5,
  Dummy: 6,
  Target: 7,
  User: 8,
  Model: 9,
  Joint: 10,
  Volume: 11,
  Occluder: 12,
} as const;

export const VisualType = {
  Object: 0,
  LitObject: 1,
  SingleMesh: 2,
  SingleMorph: 3,
  Billboard: 4,
  Morph: 5,
  Lens: 6,
  Projector: 7,
  Mirror: 8,
  Emitor: 9,
} as const;

export interface Material4DS {
  flags: number;
  ambient: [number, number, number];
  diffuse: [number, number, number];
  emissive: [number, number, number];
  opacity: number;
  envLevel?: number;
  envTexture?: string;
  diffuseTexture?: string;
  opacityTexture?: string;
  animFrames?: number;
  animDelay?: number;
}

export interface FaceGroup {
  indices: Uint16Array; // triangle list
  materialId: number; // 1-based, 0 = none
}

/** Skinning data of one LOD of a SingleMesh / SingleMorph frame (format v29). */
export interface SkinLod {
  /** vertices at the end of the buffer that stay on the skin frame itself (weight 1.0) */
  rootVertices: number;
  bones: SkinBone[];
}

export interface SkinBone {
  /** mesh space → bone space (inverse bind), 16 floats as stored (D3D row-vector layout = three.js column-major) */
  inverseBind: Float32Array;
  /** vertices fully bound to this bone (come first in its block) */
  fullVertices: number;
  /** weight of each following partially bound vertex; the rest (1 - w) goes to parentId */
  weights: Float32Array;
  /** 1-based parent bone index, 0 = the skin frame itself */
  parentId: number;
}

export interface Lod {
  distance: number;
  /** interleaved per-vertex: px py pz nx ny nz u v */
  vertices: Float32Array;
  vertexCount: number;
  faceGroups: FaceGroup[];
}

export interface Frame4DS {
  index: number; // 1-based (parentId refers to this)
  type: number;
  visualType: number;
  visualFlags: number;
  parentId: number;
  position: [number, number, number];
  scale: [number, number, number];
  rotation: [number, number, number, number]; // x y z w
  cullingFlags: number;
  name: string;
  params: string;
  /** For visual frames with geometry. If instanceId > 0, geometry is shared from that frame. */
  instanceId?: number;
  lods?: Lod[];
  billboardAxis?: number;
  /** SingleMesh / SingleMorph skinning, one entry per LOD */
  skin?: SkinLod[];
  /** Morph / SingleMorph targets (faces) */
  morph?: Morph4DS;
  /** Joint frames: index of the bone in the skin's bone list */
  boneId?: number;
  /** lens flare / glow sprites (visual type Lens) */
  glows?: { position: number; materialId: number }[];
  dummyBox?: [number, number, number, number, number, number];
  /** sector / occluder hull (sectors: world space, occluders: local space) */
  hull?: { vertices: Float32Array; indices: Uint16Array };
  /** sector portals (world space): the openings (doors, windows) through which the sector is seen */
  portals?: Portal4DS[];
}

export interface Portal4DS {
  /** plane: normal + d, n·p + d = 0 (world space) */
  plane: [number, number, number, number];
  /** 4 = enabled; 0x40 seen too */
  flags: number;
  /** distances, 0 = always (the only values seen in the game) */
  near: number;
  far: number;
  vertices: Float32Array;
}

export interface Model4DS {
  version: number;
  materials: Material4DS[];
  frames: Frame4DS[];
  hasAnimation: boolean;
}

function readMaterial(r: BinaryReader): Material4DS {
  const flags = r.u32() >>> 0;
  const m: Material4DS = {
    flags,
    ambient: r.vec3(),
    diffuse: r.vec3(),
    emissive: r.vec3(),
    opacity: r.f32(),
  };
  let hasTex = false;
  if (flags & MtlFlag.EnvTex) {
    m.envLevel = r.f32();
    m.envTexture = r.str8().toLowerCase();
  }
  if (flags & MtlFlag.DiffuseTex) {
    hasTex = true;
    m.diffuseTexture = r.str8().toLowerCase();
  }
  if (flags & MtlFlag.OpacityTex && !(flags & MtlFlag.ImageAlpha)) {
    hasTex = true;
    m.opacityTexture = r.str8().toLowerCase();
  }
  if (!hasTex) r.skip(1);
  if (flags & MtlFlag.OpacityTexAnim || flags & MtlFlag.DiffuseTexAnim) {
    // low byte = frame count; the next byte carries flags (0x114 = 20 frames for 2vlny00…19)
    m.animFrames = r.u32() & 0xff;
    r.skip(2);
    m.animDelay = r.u32();
    r.skip(8);
  }
  return m;
}

function readObject(r: BinaryReader, f: Frame4DS): void {
  f.instanceId = r.u16();
  f.lods = [];
  if (f.instanceId !== 0) return;
  const numLods = r.u8();
  for (let l = 0; l < numLods; l++) {
    const distance = r.f32();
    const vertexCount = r.u16();
    const vertices = r.f32array(vertexCount * 8);
    const numGroups = r.u8();
    const faceGroups: FaceGroup[] = [];
    for (let g = 0; g < numGroups; g++) {
      const numFaces = r.u16();
      const indices = r.u16array(numFaces * 3);
      const materialId = r.u16();
      faceGroups.push({ indices, materialId });
    }
    f.lods.push({ distance, vertices, vertexCount, faceGroups });
  }
}

function readSingleMesh(r: BinaryReader, numLods: number): SkinLod[] {
  const lods: SkinLod[] = [];
  for (let l = 0; l < numLods; l++) {
    const numBones = r.u8();
    const rootVertices = r.u32();
    r.skip(24); // bbox
    const bones: SkinBone[] = [];
    for (let b = 0; b < numBones; b++) {
      const inverseBind = r.f32array(16);
      const fullVertices = r.u32();
      const weighted = r.u32();
      const parentId = r.u32();
      r.skip(24); // bbox
      bones.push({ inverseBind, fullVertices, weights: r.f32array(weighted), parentId });
    }
    lods.push({ rootVertices, bones });
  }
  return lods;
}

/**
 * Morph targets (faces of characters: lip-sync / expressions, also some animated props).
 * Per LOD and channel: the morphed vertices (indices into the LOD's vertex list) and for every target their
 * position + normal. A channel is one independently weighted group (e.g. mouth, eyes).
 */
export interface Morph4DS {
  targets: number;
  channels: number;
  /** per LOD, per channel */
  lods: MorphChannel[][];
}
export interface MorphChannel {
  /** vertex × target × (px py pz nx ny nz) */
  data: Float32Array;
  /** LOD vertex index of every morphed vertex (null = the first n vertices) */
  indices: Uint16Array | null;
  count: number;
}

function readMorph(r: BinaryReader): Morph4DS | undefined {
  const targets = r.u8();
  if (targets === 0) return undefined;
  const channels = r.u8();
  const numLods = r.u8();
  const lods: MorphChannel[][] = [];
  for (let l = 0; l < numLods; l++) {
    const list: MorphChannel[] = [];
    for (let c = 0; c < channels; c++) {
      const count = r.u16();
      let data: Float32Array = new Float32Array(0);
      let indices: Uint16Array | null = null;
      if (count > 0) {
        data = r.f32array(count * targets * 6);
        if (r.u8()) indices = r.u16array(count);
      }
      list.push({ data, indices, count });
    }
    lods.push(list);
  }
  r.skip(24 + 12 + 4); // bbox, centre, radius
  return { targets, channels, lods };
}

function readFrame(r: BinaryReader, index: number): Frame4DS {
  const type = r.u8();
  let visualType = -1;
  let visualFlags = 0;
  if (type === FrameType.Visual) {
    visualType = r.u8();
    visualFlags = r.u16();
  }
  const f: Frame4DS = {
    index,
    type,
    visualType,
    visualFlags,
    parentId: r.u16(),
    position: r.vec3(),
    scale: r.vec3(),
    rotation: r.quatWXYZ(),
    cullingFlags: r.u8(),
    name: r.str8(),
    params: r.str8(),
  };

  switch (type) {
    case FrameType.Visual:
      switch (visualType) {
        case VisualType.Object:
        case VisualType.LitObject:
          readObject(r, f);
          break;
        case VisualType.SingleMesh:
          readObject(r, f);
          f.skin = readSingleMesh(r, f.lods!.length);
          break;
        case VisualType.SingleMorph:
          readObject(r, f);
          f.skin = readSingleMesh(r, f.lods!.length);
          f.morph = readMorph(r);
          break;
        case VisualType.Billboard:
          readObject(r, f);
          f.billboardAxis = r.u32();
          r.skip(1);
          break;
        case VisualType.Morph:
          readObject(r, f);
          f.morph = readMorph(r);
          break;
        case VisualType.Lens: {
          const n = r.u8();
          f.glows = [];
          for (let i = 0; i < n; i++) f.glows.push({ position: r.f32(), materialId: r.u16() });
          break;
        }
        case VisualType.Projector:
          r.skip(4);
          break;
        case VisualType.Mirror: {
          r.skip(24 + 16 + 64 + 12 + 4);
          const nv = r.u32();
          const nf = r.u32();
          r.skip(nv * 12 + nf * 6);
          break;
        }
        case VisualType.Emitor:
          r.skip(5);
          break;
        default:
          throw new Error(`4DS: unknown visual type ${visualType} in frame "${f.name}"`);
      }
      break;
    case FrameType.Light:
      r.skip(84);
      break;
    case FrameType.Sector: {
      r.skip(8);
      const nv = r.u32();
      const nf = r.u32();
      f.hull = { vertices: r.f32array(nv * 3), indices: r.u16array(nf * 3) };
      r.skip(24);
      const np = r.u8();
      f.portals = [];
      for (let p = 0; p < np; p++) {
        const pv = r.u8();
        // u32 flags, f32 near, f32 far, plane normal + d, vertices
        const flags = r.u32();
        const near = r.f32();
        const far = r.f32();
        const plane = Array.from(r.f32array(4)) as [number, number, number, number];
        f.portals.push({ plane, flags, near, far, vertices: r.f32array(pv * 3) });
      }
      break;
    }
    case FrameType.Dummy: {
      const b = r.f32array(6);
      f.dummyBox = [b[0], b[1], b[2], b[3], b[4], b[5]];
      break;
    }
    case FrameType.Target: {
      r.skip(2);
      const n = r.u8();
      r.skip(n * 2);
      break;
    }
    case FrameType.Joint:
      r.skip(64);
      f.boneId = r.u32();
      break;
    case FrameType.Occluder: {
      const nv = r.u32();
      const nf = r.u32();
      f.hull = { vertices: r.f32array(nv * 3), indices: r.u16array(nf * 3) };
      break;
    }
    default:
      throw new Error(`4DS: unknown frame type ${type} in frame "${f.name}"`);
  }
  return f;
}

export function parse4DS(buffer: ArrayBuffer): Model4DS {
  const r = new BinaryReader(buffer);
  const magic = r.str(4);
  if (magic !== "4DS") throw new Error("Not a 4DS file");
  const version = r.u16();
  if (version === 58) return parseV58(new Uint8Array(buffer));
  if (version !== 29 && version !== 27) throw new Error(`Unsupported 4DS version ${version}`);
  r.skip(8); // FILETIME
  const materials: Material4DS[] = [];
  const nm = r.u16();
  for (let i = 0; i < nm; i++) materials.push(readMaterial(r));
  const frames: Frame4DS[] = [];
  const nf = r.u16();
  for (let i = 0; i < nf; i++) frames.push(readFrame(r, i + 1));
  const hasAnimation = !r.eof && r.u8() !== 0;
  return { version, materials, frames, hasAnimation };
}

/**
 * Version 58 – a different (older / tool) export; the game ships exactly one: models/tvoda01.4ds (an
 * unused 2.2 km water plane). Layout as far as needed: FILETIME, u8 len + name, u8, u16 vertexCount,
 * u16 1, f32, vertices (pos3 normal3 uv2), u16 0, u16 faceCount, faces (3×u16), then the material as
 * zero-terminated strings ("tvoda", "TVODA.BMP", colours) and the frame ("Box53", u32, position).
 */
function parseV58(b: Uint8Array): Model4DS {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 14;
  const nameLen = b[o++];
  const name = String.fromCharCode(...b.subarray(o, o + nameLen));
  o += nameLen + 1;
  const vertexCount = dv.getUint16(o, true);
  o += 2 + 2 + 4;
  const vertices = new Float32Array(vertexCount * 8);
  for (let i = 0; i < vertexCount * 8; i++) vertices[i] = dv.getFloat32(o + i * 4, true);
  o += vertexCount * 32;
  o += 2;
  const faceCount = dv.getUint16(o, true);
  o += 2;
  const indices = new Uint16Array(faceCount * 3);
  for (let i = 0; i < faceCount * 3; i++) indices[i] = dv.getUint16(o + i * 2, true);
  o += faceCount * 6;
  if (o > b.length || indices.some((i) => i >= vertexCount)) throw new Error("4DS v58: unexpected layout");
  const tail = String.fromCharCode(...b.subarray(o));
  const tex = /[\w-]+\.bmp/i.exec(tail)?.[0].toLowerCase();
  const position: [number, number, number] = [0, 0, 0];
  const at = tail.lastIndexOf(name + "\0");
  if (at >= 0 && o + at + nameLen + 1 + 16 <= b.length) {
    const p = o + at + nameLen + 1 + 4;
    for (let k = 0; k < 3; k++) position[k] = dv.getFloat32(p + k * 4, true);
  }
  const material: Material4DS = {
    flags: tex ? MtlFlag.DiffuseTex : 0,
    ambient: [1, 1, 1],
    diffuse: [1, 1, 1],
    emissive: [0, 0, 0],
    opacity: 1,
    diffuseTexture: tex,
  };
  const frame: Frame4DS = {
    index: 1,
    type: FrameType.Visual,
    visualType: VisualType.Object,
    visualFlags: 0,
    parentId: 0,
    position,
    scale: [1, 1, 1],
    rotation: [0, 0, 0, 1],
    cullingFlags: 9,
    name,
    params: "",
    instanceId: 0,
    lods: [{ distance: 0, vertices, vertexCount, faceGroups: [{ indices, materialId: 1 }] }],
  };
  return { version: 58, materials: [material], frames: [frame], hasAnimation: false };
}
