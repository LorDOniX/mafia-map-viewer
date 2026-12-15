// CPU skinning of Mafia character meshes (SingleMesh / SingleMorph frames) into a static pose.
// Vertex order per LOD: for every bone its fully bound vertices, then its partially bound ones
// (weight w to the bone, 1 - w to its parent bone), the skin frame's own vertices last.
import * as THREE from "three";
import { FrameType, type Frame4DS, type Model4DS } from "../formats/fourds.ts";
import type { Anim5DS, AnimNode } from "../formats/fiveds.ts";

function frameLocal(f: Frame4DS, node: AnimNode | undefined, frame: number): THREE.Matrix4 {
  const key = <T,>(t: { frames: Uint16Array; values: T[] } | undefined): T | undefined => {
    if (!t || !t.values.length) return undefined;
    // last key at or before the frame (poses are sampled, no interpolation needed)
    let best = 0;
    for (let i = 0; i < t.frames.length; i++) if (t.frames[i] <= frame) best = i;
    return t.values[best];
  };
  const p = key(node?.position) ?? f.position;
  const q = key(node?.rotation);
  // stored w x y z → three (x y z w), conjugated like 4DS frames
  const rot = q ? new THREE.Quaternion(-q[1], -q[2], -q[3], q[0]) : new THREE.Quaternion(-f.rotation[0], -f.rotation[1], -f.rotation[2], f.rotation[3]);
  return new THREE.Matrix4().compose(new THREE.Vector3(p[0], p[1], p[2]), rot.normalize(), new THREE.Vector3(...f.scale));
}

/** bone index → matrix mapping skin-frame space to the bone's posed space (skin frame space), i.e. J_b */
export function jointMatrices(model: Model4DS, skin: Frame4DS, anim: Anim5DS | null, frame = 0): Map<number, THREE.Matrix4> {
  const nodes = new Map(anim?.nodes.map((n) => [n.name.toLowerCase(), n]) ?? []);
  const cache = new Map<number, THREE.Matrix4 | null>();
  const resolve = (f: Frame4DS): THREE.Matrix4 | null => {
    if (cache.has(f.index)) return cache.get(f.index)!;
    let m: THREE.Matrix4 | null = null;
    const local = frameLocal(f, nodes.get(f.name.toLowerCase()), frame);
    if (f.parentId === skin.index) m = local;
    else {
      const parent = model.frames[f.parentId - 1];
      const pm = parent && parent.index !== f.index ? resolve(parent) : null;
      m = pm ? pm.clone().multiply(local) : null;
    }
    cache.set(f.index, m);
    return m;
  };
  const out = new Map<number, THREE.Matrix4>();
  for (const f of model.frames) {
    if (f.type !== FrameType.Joint || f.boneId === undefined) continue;
    const m = resolve(f);
    if (m) out.set(f.boneId, m);
  }
  return out;
}

/**
 * Returns a posed copy of the interleaved vertex buffer (px py pz nx ny nz u v) of one LOD,
 * or null when the skin data does not match the vertex count.
 */
export function poseVertices(model: Model4DS, skin: Frame4DS, lodIndex: number, anim: Anim5DS | null, frame = 0): Float32Array | null {
  const lod = skin.lods?.[lodIndex];
  const sl = skin.skin?.[lodIndex];
  if (!lod || !sl) return null;
  const total = sl.rootVertices + sl.bones.reduce((a, b) => a + b.fullVertices + b.weights.length, 0);
  if (total !== lod.vertexCount) return null;
  const joints = jointMatrices(model, skin, anim, frame);
  // per bone: posed * inverseBind
  const skinM = sl.bones.map((b, i) => {
    const j = joints.get(i);
    return j ? j.clone().multiply(new THREE.Matrix4().fromArray(b.inverseBind)) : new THREE.Matrix4();
  });
  const normM = skinM.map((m) => new THREE.Matrix3().setFromMatrix4(m));
  const src = lod.vertices;
  const out = new Float32Array(src);
  const p = new THREE.Vector3(), n = new THREE.Vector3(), p2 = new THREE.Vector3(), n2 = new THREE.Vector3();
  const apply = (v: number, a: number, b: number, w: number) => {
    const o = v * 8;
    p.set(src[o], src[o + 1], src[o + 2]).applyMatrix4(skinM[a]);
    n.set(src[o + 3], src[o + 4], src[o + 5]).applyMatrix3(normM[a]);
    if (w < 1) {
      p2.set(src[o], src[o + 1], src[o + 2]);
      n2.set(src[o + 3], src[o + 4], src[o + 5]);
      if (b >= 0) {
        p2.applyMatrix4(skinM[b]);
        n2.applyMatrix3(normM[b]);
      }
      p.multiplyScalar(w).addScaledVector(p2, 1 - w);
      n.multiplyScalar(w).addScaledVector(n2, 1 - w);
    }
    n.normalize();
    out[o] = p.x; out[o + 1] = p.y; out[o + 2] = p.z;
    out[o + 3] = n.x; out[o + 4] = n.y; out[o + 5] = n.z;
  };
  let v = 0;
  sl.bones.forEach((b, i) => {
    for (let k = 0; k < b.fullVertices; k++) apply(v++, i, -1, 1);
    for (let k = 0; k < b.weights.length; k++) apply(v++, i, b.parentId - 1, b.weights[k]);
  });
  return out; // root vertices (the rest) stay as they are
}

/** skinIndex / skinWeight attributes for one LOD; bone index bones.length = the skinned frame itself */
export function skinAttributes(skin: Frame4DS, lodIndex: number): { index: THREE.Uint16BufferAttribute; weight: THREE.Float32BufferAttribute } | null {
  const lod = skin.lods?.[lodIndex];
  const sl = skin.skin?.[lodIndex];
  if (!lod || !sl) return null;
  const total = sl.rootVertices + sl.bones.reduce((a, b) => a + b.fullVertices + b.weights.length, 0);
  if (total !== lod.vertexCount) return null;
  const root = sl.bones.length;
  const idx = new Uint16Array(total * 4);
  const wt = new Float32Array(total * 4);
  let v = 0;
  sl.bones.forEach((b, i) => {
    for (let k = 0; k < b.fullVertices; k++, v++) {
      idx[v * 4] = i;
      wt[v * 4] = 1;
    }
    for (let k = 0; k < b.weights.length; k++, v++) {
      idx[v * 4] = i;
      wt[v * 4] = b.weights[k];
      idx[v * 4 + 1] = b.parentId > 0 ? b.parentId - 1 : root;
      wt[v * 4 + 1] = 1 - b.weights[k];
    }
  });
  for (; v < total; v++) {
    idx[v * 4] = root;
    wt[v * 4] = 1;
  }
  return { index: new THREE.Uint16BufferAttribute(idx, 4), weight: new THREE.Float32BufferAttribute(wt, 4) };
}
