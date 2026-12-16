import * as THREE from "three";
import type { PartBatch, PlacementInfo } from "./batches.ts";

/**
 * Static geometry merging: parts that are placed at most MERGE_MAX_INSTANCES times, have a single LOD and are not
 * billboards get baked into big meshes – one per (layer, 1 km grid cell, material).
 * Cuts thousands of draw calls to a few hundred while keeping frustum culling per cell.
 * Picking and hiding still work per placement via triangle ranges.
 */

const CELL = 1000;
/** batches with more placements than this stay instanced */
export let MERGE_MAX_INSTANCES = 64;
export function setMergeMaxInstances(n: number) {
  MERGE_MAX_INSTANCES = n;
}

interface Range {
  start: number; // first index in the full index buffer
  count: number;
  batch: PartBatch;
  instance: number; // index into batch.placements
}

export class MergedChunk {
  readonly mesh: THREE.Mesh;
  readonly ranges: Range[];
  /** interior sector of all its placements, undefined = outdoors */
  sector?: string;
  private readonly fullIndex: Uint32Array;
  private hiddenKey = "";

  constructor(
    material: THREE.Material,
    positions: Float32Array,
    normals: Float32Array,
    uvs: Float32Array,
    index: Uint32Array,
    ranges: Range[],
    extra: Record<string, { array: Float32Array; size: number }> = {},
  ) {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    g.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    g.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    for (const [name, a] of Object.entries(extra)) g.setAttribute(name, new THREE.BufferAttribute(a.array, a.size));
    g.setIndex(new THREE.BufferAttribute(index.slice(), 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    this.fullIndex = index;
    this.ranges = ranges;
    this.mesh = new THREE.Mesh(g, material);
    this.mesh.matrixAutoUpdate = false;
    this.mesh.userData.chunk = this;
    this.mesh.name = `merged:${material.name}`;
  }

  /** placement under a raycast face index */
  placementFor(faceIndex: number): { batch: PartBatch; placement: PlacementInfo } | undefined {
    // faceIndex refers to the *current* index buffer, which skips hidden ranges
    let idx = faceIndex * 3;
    for (const r of this.ranges) {
      if (r.batch.hidden[r.instance]) continue;
      if (idx < r.count) return { batch: r.batch, placement: r.batch.placements[r.instance] };
      idx -= r.count;
    }
    return undefined;
  }

  /** Rebuild the index buffer if hidden flags of any contained placement changed. */
  syncHidden() {
    let key = "";
    for (const r of this.ranges) key += r.batch.hidden[r.instance] ? "1" : "0";
    if (key === this.hiddenKey) return;
    this.hiddenKey = key;
    const out = new Uint32Array(this.fullIndex.length);
    let o = 0;
    for (const r of this.ranges) {
      if (r.batch.hidden[r.instance]) continue;
      out.set(this.fullIndex.subarray(r.start, r.start + r.count), o);
      o += r.count;
    }
    const g = this.mesh.geometry;
    g.setIndex(new THREE.BufferAttribute(out.subarray(0, o), 1));
    this.mesh.visible = o > 0;
  }
}

interface Bucket {
  material: THREE.Material;
  items: { batch: PartBatch; instance: number; geometry: THREE.BufferGeometry; group: THREE.GeometryGroup; matrix: THREE.Matrix4 }[];
  vertexCount: number;
  indexCount: number;
  sector?: string;
}

/** Can this batch be merged? */
export function isMergeable(b: PartBatch): boolean {
  // blended (transparent) parts stay separate objects so three.js can sort them back to front
  return (
    !b.multiLod &&
    b.part.billboardAxis === undefined &&
    b.placements.length <= MERGE_MAX_INSTANCES &&
    !b.part.lods[0].materials.some((m) => m.transparent && !m.depthWrite)
  );
}

/**
 * Merge the given batches. Their InstancedMeshes are removed from `layer`, merged meshes added.
 * Returns created chunks.
 */
export function mergeBatches(batches: PartBatch[], layer: THREE.Group): MergedChunk[] {
  const buckets = new Map<string, Bucket>();
  const matIds = new Map<THREE.Material, number>();
  const pos = new THREE.Vector3();
  for (const b of batches) {
    for (const m of b.meshes) layer.remove(m);
    b.merged = true;
    const lod = b.part.lods[0];
    const g = lod.geometry;
    for (let i = 0; i < b.placements.length; i++) {
      const matrix = b.matrices[i];
      pos.setFromMatrixPosition(matrix);
      if (g.boundingSphere) pos.copy(g.boundingSphere.center).applyMatrix4(matrix);
      const cell = `${Math.floor(pos.x / CELL)},${Math.floor(pos.z / CELL)}`;
      for (const group of g.groups) {
        const material = lod.materials[group.materialIndex ?? 0];
        if (!material) continue;
        let id = matIds.get(material);
        if (id === undefined) matIds.set(material, (id = matIds.size));
        // interiors (sectors) get their own chunks, so sectors.ts can hide them as a whole
        const sector = b.placements[i].sector;
        const key = `${cell}|${sector ?? ""}|${id}`;
        let bucket = buckets.get(key);
        if (!bucket) buckets.set(key, (bucket = { material, items: [], vertexCount: 0, indexCount: 0, sector }));
        bucket.items.push({ batch: b, instance: i, geometry: g, group, matrix });
        bucket.indexCount += group.count;
      }
    }
  }

  const chunks: MergedChunk[] = [];
  const v = new THREE.Vector3();
  const nm = new THREE.Matrix3();
  for (const bucket of buckets.values()) {
    // collect only the vertices referenced by each group (compact)
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    // lightmapped geometry carries a second uv set (lightmap atlas) or vertex colours; materials are per kind
    const first = bucket.items[0].geometry;
    const extraNames = ["uv1", "color"].filter((n) => first.getAttribute(n));
    const extra: Record<string, number[]> = Object.fromEntries(extraNames.map((n) => [n, []]));
    const index = new Uint32Array(bucket.indexCount);
    const ranges: Range[] = [];
    let io = 0;
    for (const it of bucket.items) {
      const srcIndex = it.geometry.index!;
      const P = it.geometry.getAttribute("position");
      const N = it.geometry.getAttribute("normal");
      const U = it.geometry.getAttribute("uv");
      nm.getNormalMatrix(it.matrix);
      const remap = new Map<number, number>();
      const start = io;
      const flip = it.matrix.determinant() < 0; // mirrored instance → reverse winding
      for (let k = it.group.start; k < it.group.start + it.group.count; k++) {
        const tri = k - it.group.start;
        const corner = tri % 3;
        const kk = flip && corner > 0 ? k + (corner === 1 ? 1 : -1) : k;
        const src = srcIndex.getX(kk);
        let dst = remap.get(src);
        if (dst === undefined) {
          dst = positions.length / 3;
          remap.set(src, dst);
          v.fromBufferAttribute(P, src).applyMatrix4(it.matrix);
          positions.push(v.x, v.y, v.z);
          v.fromBufferAttribute(N, src).applyMatrix3(nm).normalize();
          normals.push(v.x, v.y, v.z);
          uvs.push(U.getX(src), U.getY(src));
          for (const n of extraNames) {
            const A = it.geometry.getAttribute(n);
            const out = extra[n];
            if (!A) out.push(...(n === "color" ? [1, 1, 1] : [0, 0]));
            else if (A.itemSize === 3) out.push(A.getX(src), A.getY(src), A.getZ(src));
            else out.push(A.getX(src), A.getY(src));
          }
        }
        index[io++] = dst;
      }
      ranges.push({ start, count: io - start, batch: it.batch, instance: it.instance });
    }
    const chunk = new MergedChunk(
      bucket.material,
      new Float32Array(positions),
      new Float32Array(normals),
      new Float32Array(uvs),
      index,
      ranges,
      Object.fromEntries(extraNames.map((n) => [n, { array: new Float32Array(extra[n]), size: n === "color" ? 3 : 2 }])),
    );
    chunk.sector = bucket.sector;
    layer.add(chunk.mesh);
    chunks.push(chunk);
  }
  return chunks;
}
