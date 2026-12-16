import * as THREE from "three";
import type { ModelPart, ModelTemplate } from "./assets.ts";

/** What the user sees when picking an object. */
export interface PlacementInfo {
  source: "scene.4ds" | "scene2.bin" | "cache.bin";
  /** object / frame name (scene2 object, cache block, scene.4ds frame) */
  name: string;
  model: string;
  /** instance matrix in mission (Mafia) space */
  matrix: THREE.Matrix4;
  /** scene2 object type / special type, for filtering */
  type?: number;
  specialType?: number;
  parent?: string;
  /** interior sector of scene.4ds the placement belongs to (lower case), undefined = outdoors */
  sector?: string;
  /** index into the mission's placement list */
  index: number;
}

/**
 * All instances of one model part. Holds one InstancedMesh per LOD level and re-buckets the
 * instances by camera distance (only when the part actually has several LODs).
 */
export class PartBatch {
  readonly part: ModelPart;
  readonly model: string;
  readonly placements: PlacementInfo[];
  /** final per-instance matrices (placement × part matrix), mission space */
  readonly matrices: THREE.Matrix4[];
  readonly origins: THREE.Vector3[];
  readonly meshes: THREE.InstancedMesh[] = [];
  /** per LOD mesh: instance slot → placement index into this batch */
  readonly slots: Int32Array[] = [];
  /** which placements are hidden (filters, mission diff) */
  readonly hidden: Uint8Array;
  private lastLod: Int8Array;
  /** baked into MergedChunks (see merge.ts) – meshes are not in the scene */
  merged = false;
  private dirty = true;

  constructor(tpl: ModelTemplate, part: ModelPart, placements: PlacementInfo[]) {
    this.part = part;
    this.model = tpl.name;
    this.placements = placements;
    this.matrices = placements.map((p) => new THREE.Matrix4().multiplyMatrices(p.matrix, part.matrix));
    this.origins = this.matrices.map((m) => new THREE.Vector3().setFromMatrixPosition(m));
    this.hidden = new Uint8Array(placements.length);
    this.lastLod = new Int8Array(placements.length).fill(-1);
    for (const lod of part.lods) {
      const mesh = new THREE.InstancedMesh(lod.geometry, lod.materials, placements.length);
      mesh.matrixAutoUpdate = false;
      mesh.name = `${tpl.name}:${part.name}`;
      mesh.userData.batch = this;
      mesh.frustumCulled = true;
      this.meshes.push(mesh);
      this.slots.push(new Int32Array(placements.length));
    }
  }

  get multiLod(): boolean {
    return this.meshes.length > 1;
  }

  get triangles(): number {
    return ((this.part.lods[0].geometry.index?.count ?? 0) / 3) * this.placements.length;
  }

  setHidden(i: number, h: boolean) {
    if (!!this.hidden[i] !== h) {
      this.hidden[i] = h ? 1 : 0;
      this.dirty = true;
    }
  }

  /**
   * Re-distribute instances into LOD meshes. `camLocal` = camera position in mission space,
   * `lodScale` multiplies the LOD switch distances (1 = like the game, larger = more detail).
   */
  update(camLocal: THREE.Vector3, lodScale: number, force = false) {
    if (this.merged) return;
    const lods = this.part.lods;
    const n = this.placements.length;
    if (!this.multiLod) {
      if (!this.dirty && !force) return;
      const mesh = this.meshes[0];
      let c = 0;
      for (let i = 0; i < n; i++) {
        if (this.hidden[i]) continue;
        mesh.setMatrixAt(c, this.matrices[i]);
        this.slots[0][c++] = i;
      }
      mesh.count = c;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      this.dirty = false;
      return;
    }
    const scaleSq = lodScale * lodScale;
    let changed = this.dirty || force;
    const choice = new Int8Array(n);
    for (let i = 0; i < n; i++) {
      if (this.hidden[i]) {
        choice[i] = -1;
      } else {
        const d = this.origins[i].distanceToSquared(camLocal);
        let l = 0;
        while (l < lods.length - 1 && d > lods[l].maxDistSq * scaleSq) l++;
        choice[i] = l;
      }
      if (choice[i] !== this.lastLod[i]) changed = true;
    }
    if (!changed) return;
    this.lastLod = choice;
    const counts = new Array(this.meshes.length).fill(0);
    for (let i = 0; i < n; i++) {
      const l = choice[i];
      if (l < 0) continue;
      const c = counts[l]++;
      this.meshes[l].setMatrixAt(c, this.matrices[i]);
      this.slots[l][c] = i;
    }
    this.meshes.forEach((m, l) => {
      m.count = counts[l];
      m.visible = counts[l] > 0;
      m.instanceMatrix.needsUpdate = true;
      m.computeBoundingSphere();
    });
    this.dirty = false;
  }

  /** placement for a raycast hit on one of this batch's meshes */
  placementFor(mesh: THREE.InstancedMesh, instanceId: number): PlacementInfo | undefined {
    const l = this.meshes.indexOf(mesh);
    if (l < 0) return undefined;
    return this.placements[this.slots[l][instanceId]];
  }
}
