import * as THREE from "three";
import type { PartBatch } from "./batches.ts";
import type { RmorfGroup } from "../formats/rmorf.ts";

/**
 * rmorf.bin: the game blends the morph targets of some objects by itself – laundry on lines, flags,
 * the petrol pump hoses, the harbour water. Their batches keep their own geometry (with relative morph
 * attributes) and every placement gets its own weights through the InstancedMesh morph texture.
 * Target 0 of these frames is the rest shape, so the motion goes between the stored shapes.
 */

interface MorphState {
  batch: PartBatch;
  /** placement index in the batch */
  index: number;
  group: RmorfGroup;
  targets: number;
  from: Float32Array;
  weights: Float32Array;
  to: number;
  t: number;
  duration: number;
}

const key = (x: number, y: number, z: number) => `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;

/** a geometry sharing `src`'s buffers + relative morph targets of the frame's LOD (null if they do not fit) */
function morphGeometry(src: THREE.BufferGeometry, batch: PartBatch, lodSource: number): THREE.BufferGeometry | null {
  const frame = batch.part.frame;
  const morph = frame.morph;
  const base = frame.lods?.[lodSource];
  const channels = morph?.lods[lodSource];
  if (!morph || !base || !channels?.length || morph.targets < 2) return null;
  const T = morph.targets;
  const nBase = base.vertexCount;
  // per base vertex: delta of every target
  const dPos = Array.from({ length: T }, () => new Float32Array(nBase * 3));
  const dNrm = Array.from({ length: T }, () => new Float32Array(nBase * 3));
  for (const ch of channels) {
    for (let i = 0; i < ch.count; i++) {
      const vi = ch.indices ? ch.indices[i] : i;
      if (vi >= nBase) continue;
      for (let t = 0; t < T; t++) {
        const o = (i * T + t) * 6;
        for (let k = 0; k < 3; k++) {
          dPos[t][vi * 3 + k] = ch.data[o + k] - base.vertices[vi * 8 + k];
          dNrm[t][vi * 3 + k] = ch.data[o + 3 + k] - base.vertices[vi * 8 + 3 + k];
        }
      }
    }
  }
  // geometry vertex → base vertex (lightmapped copies have their own vertex order)
  const pos = src.getAttribute("position");
  const lookup = new Map<string, number>();
  for (let i = nBase - 1; i >= 0; i--) lookup.set(key(base.vertices[i * 8], base.vertices[i * 8 + 1], base.vertices[i * 8 + 2]), i);
  const map = new Int32Array(pos.count);
  let found = 0;
  for (let i = 0; i < pos.count; i++) {
    const bi = lookup.get(key(pos.getX(i), pos.getY(i), pos.getZ(i)));
    map[i] = bi ?? -1;
    if (bi !== undefined) found++;
  }
  if (found < pos.count * 0.9) return null;
  const g = new THREE.BufferGeometry();
  g.setIndex(src.index);
  for (const [name, attr] of Object.entries(src.attributes)) g.setAttribute(name, attr);
  for (const grp of src.groups) g.addGroup(grp.start, grp.count, grp.materialIndex);
  const mp: THREE.BufferAttribute[] = [];
  const mn: THREE.BufferAttribute[] = [];
  let maxDelta = 0;
  for (let t = 0; t < T; t++) {
    const p = new Float32Array(pos.count * 3);
    const n = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      const bi = map[i];
      if (bi < 0) continue;
      for (let k = 0; k < 3; k++) {
        p[i * 3 + k] = dPos[t][bi * 3 + k];
        n[i * 3 + k] = dNrm[t][bi * 3 + k];
        maxDelta = Math.max(maxDelta, Math.abs(p[i * 3 + k]));
      }
    }
    mp.push(new THREE.BufferAttribute(p, 3));
    mn.push(new THREE.BufferAttribute(n, 3));
  }
  g.morphAttributes.position = mp;
  g.morphAttributes.normal = mn;
  g.morphTargetsRelative = true;
  src.computeBoundingSphere();
  // room for the motion, so frustum culling never drops a bent piece
  if (src.boundingSphere) g.boundingSphere = new THREE.Sphere(src.boundingSphere.center.clone(), src.boundingSphere.radius + maxDelta);
  return g;
}

export class RandomMorphs {
  private states: MorphState[] = [];
  private byBatch = new Map<PartBatch, Map<number, MorphState>>();
  enabled = true;

  /** batches holding rmorf objects (they must not be merged into static chunks) */
  constructor(batches: PartBatch[], groups: RmorfGroup[]) {
    const wanted = new Map<string, RmorfGroup>();
    for (const g of groups) for (const o of g.objects) wanted.set(`${(o.object ?? "").toLowerCase()}|${o.frame.toLowerCase()}`, g);
    for (const b of batches) {
      const frame = b.part.frame;
      if (!frame.morph) continue;
      const fname = frame.name.toLowerCase();
      b.placements.forEach((p, index) => {
        const g = wanted.get(`${p.source === "scene.4ds" ? "" : p.name.toLowerCase()}|${fname}`);
        if (!g) return;
        let m = this.byBatch.get(b);
        if (!m) this.byBatch.set(b, (m = new Map()));
        const T = frame.morph!.targets;
        const s: MorphState = { batch: b, index, group: g, targets: T, from: new Float32Array(T), weights: new Float32Array(T), to: 0, t: 0, duration: 0 };
        s.weights[0] = 1;
        // start somewhere in the cycle, so equal objects do not move in sync
        this.next(s);
        s.t = Math.random() * s.duration;
        m.set(index, s);
        this.states.push(s);
      });
    }
    for (const [b, m] of [...this.byBatch]) {
      let ok = true;
      b.meshes.forEach((mesh, l) => {
        const geo = morphGeometry(mesh.geometry, b, b.part.lods[l].source);
        if (!geo) return void (ok = false);
        mesh.geometry = geo;
        const len = (geo.morphAttributes.position?.length ?? 0) + 1;
        const n = b.placements.length;
        mesh.morphTexture = new THREE.DataTexture(new Float32Array(len * n), len, n, THREE.RedFormat, THREE.FloatType);
      });
      if (!ok) {
        this.byBatch.delete(b);
        this.states = this.states.filter((s) => !m.has(s.index) || s.batch !== b);
      }
    }
  }

  get count() {
    return this.states.length;
  }

  has(b: PartBatch) {
    return this.byBatch.has(b);
  }

  private next(s: MorphState) {
    s.from.set(s.weights);
    // flag 0x80: go through the shapes in order (a flag waving), else a random other shape
    if (s.group.flags & 0x80) s.to = (s.to + 1) % s.targets;
    else {
      let to = Math.floor(Math.random() * (s.targets - 1));
      if (to >= s.to) to++;
      s.to = to;
    }
    s.t = 0;
    s.duration = Math.max(0.05, (s.group.time + Math.random() * s.group.random) / 1000);
  }

  update(dt: number) {
    if (!this.states.length) return;
    for (const s of this.states) {
      if (this.enabled) {
        s.t += dt;
        if (s.t >= s.duration) {
          s.weights.fill(0);
          s.weights[s.to] = 1;
          this.next(s);
        }
        const f = s.t / s.duration;
        const k = f * f * (3 - 2 * f);
        for (let i = 0; i < s.targets; i++) s.weights[i] = s.from[i] * (1 - k) + (i === s.to ? k : 0);
      } else {
        s.weights.fill(0);
        s.weights[0] = 1;
      }
    }
    for (const [b, m] of this.byBatch) {
      b.meshes.forEach((mesh, l) => {
        const tex = mesh.morphTexture;
        if (!tex || !mesh.count) return;
        const data = tex.image.data as Float32Array;
        const len = tex.image.width;
        for (let c = 0; c < mesh.count; c++) {
          const s = m.get(b.slots[l][c]);
          const o = c * len;
          data[o] = 1; // relative morphs: base influence 1
          for (let t = 0; t < len - 1; t++) data[o + 1 + t] = s ? s.weights[t] : t === 0 ? 1 : 0;
        }
        tex.needsUpdate = true;
      });
    }
  }
}
