// Static collision world from tree.klz (the game's own collision data) for walking around.
// Triangles reference vertices of scene.4ds frames / scene2 models (resolved via "links");
// boxes become 12 triangles, cylinders vertical circles. Everything is converted to three.js
// world space (mission root flips Z) and put into a 2D grid (XZ) for fast queries.
import * as THREE from "three";
import { fetchGameFile, loadModel } from "./assets.ts";
import { parseKlz, type CollisionData } from "../formats/navigation.ts";
import type { LoadedMission } from "./mission.ts";

type PosAttr = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

/** resolve a klz link (frame / object name) → LOD0 positions + mission-local matrix */
export function linkResolver(mission: LoadedMission, klz: CollisionData) {
  const cache = new Map<number, { pos: PosAttr; matrix: THREE.Matrix4 } | null>();
  // hidden frames too: invisible collision walls ("stairs kolize", "kolhid02"…) are linked from tree.klz
  const parts = new Map([...(mission.sceneModel?.hiddenParts ?? []), ...(mission.sceneModel?.parts ?? [])].map((p) => [p.name, p]));
  const objects = new Map(mission.scene2.objects.map((o) => [o.name, o]));
  return async (link: number) => {
    if (cache.has(link)) return cache.get(link)!;
    const name = klz.links[link];
    let res: { pos: PosAttr; matrix: THREE.Matrix4 } | null = null;
    const scenePart = parts.get(name);
    if (scenePart) res = { pos: (scenePart.baseLods ?? scenePart.lods)[0].geometry.getAttribute("position"), matrix: scenePart.matrix };
    else {
      const o = objects.get(name);
      const wm = mission.objectMatrices.get(name);
      if (o?.model && wm) {
        const mt = await loadModel(`models/${o.model}`);
        const part = mt?.parts[0];
        if (part) res = { pos: part.lods[0].geometry.getAttribute("position"), matrix: wm.clone().multiply(part.matrix) };
      }
    }
    cache.set(link, res);
    return res;
  };
}

const CELL = 4;

export class CollisionWorld {
  /** triangles, 9 floats each (world space) */
  readonly tri: Float32Array;
  /** unit normal per triangle */
  readonly normals: Float32Array;
  /** surface material per triangle (tables/materials.def index; byte 3 of the klz properties) */
  readonly materials: Uint8Array;
  readonly cylinders: { x: number; z: number; r: number; y0: number; y1: number }[];
  private grid = new Map<number, number[]>();
  private cylGrid = new Map<number, number[]>();
  private stamp: Uint32Array;
  private stampId = 1;

  private constructor(tri: number[], materials: number[], cylinders: CollisionWorld["cylinders"]) {
    this.tri = new Float32Array(tri);
    this.materials = new Uint8Array(materials);
    const n = this.tri.length / 9;
    this.normals = new Float32Array(n * 3);
    this.stamp = new Uint32Array(n);
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const t = this.tri;
      a.set(t[i * 9], t[i * 9 + 1], t[i * 9 + 2]);
      b.set(t[i * 9 + 3], t[i * 9 + 4], t[i * 9 + 5]);
      c.set(t[i * 9 + 6], t[i * 9 + 7], t[i * 9 + 8]);
      b.sub(a);
      c.sub(a);
      b.cross(c).normalize();
      this.normals.set([b.x, b.y, b.z], i * 3);
      const minX = Math.min(t[i * 9], t[i * 9 + 3], t[i * 9 + 6]);
      const maxX = Math.max(t[i * 9], t[i * 9 + 3], t[i * 9 + 6]);
      const minZ = Math.min(t[i * 9 + 2], t[i * 9 + 5], t[i * 9 + 8]);
      const maxZ = Math.max(t[i * 9 + 2], t[i * 9 + 5], t[i * 9 + 8]);
      this.insert(this.grid, minX, minZ, maxX, maxZ, i);
    }
    this.cylinders = cylinders;
    cylinders.forEach((cy, i) => this.insert(this.cylGrid, cy.x - cy.r, cy.z - cy.r, cy.x + cy.r, cy.z + cy.r, i));
  }

  private key(cx: number, cz: number) {
    return (cx + 32768) * 65536 + (cz + 32768);
  }

  private insert(grid: Map<number, number[]>, minX: number, minZ: number, maxX: number, maxZ: number, i: number) {
    const x0 = Math.floor(minX / CELL), x1 = Math.floor(maxX / CELL);
    const z0 = Math.floor(minZ / CELL), z1 = Math.floor(maxZ / CELL);
    if ((x1 - x0 + 1) * (z1 - z0 + 1) > 20000) return; // degenerate giant triangle
    for (let x = x0; x <= x1; x++)
      for (let z = z0; z <= z1; z++) {
        const k = this.key(x, z);
        let l = grid.get(k);
        if (!l) grid.set(k, (l = []));
        l.push(i);
      }
  }

  /** triangle indices around an XZ point (radius in metres), each once */
  query(x: number, z: number, r: number, out: number[] = []): number[] {
    out.length = 0;
    const id = ++this.stampId;
    const x0 = Math.floor((x - r) / CELL), x1 = Math.floor((x + r) / CELL);
    const z0 = Math.floor((z - r) / CELL), z1 = Math.floor((z + r) / CELL);
    for (let cx = x0; cx <= x1; cx++)
      for (let cz = z0; cz <= z1; cz++) {
        const l = this.grid.get(this.key(cx, cz));
        if (!l) continue;
        for (const i of l)
          if (this.stamp[i] !== id) {
            this.stamp[i] = id;
            out.push(i);
          }
      }
    return out;
  }

  cylindersNear(x: number, z: number): number[] {
    return this.cylGrid.get(this.key(Math.floor(x / CELL), Math.floor(z / CELL))) ?? [];
  }

  /** highest walkable surface at (x, z) not above maxY, or null */
  groundAt(x: number, z: number, maxY: number, minNormalY = 0.45): number | null {
    let best: number | null = null;
    const t = this.tri;
    this.groundTri = -1;
    for (const i of this.query(x, z, 0.01, tmpList)) {
      if (this.normals[i * 3 + 1] < minNormalY && this.normals[i * 3 + 1] > -minNormalY) continue; // walls
      const y = rayDownTriangle(t, i * 9, x, z);
      if (y !== null && y <= maxY && (best === null || y > best)) {
        best = y;
        this.groundTri = i;
      }
    }
    return best;
  }

  /** triangle found by the last groundAt (-1 = none) */
  groundTri = -1;

  /** surface material under (x, z) – see groundAt; 0 = none */
  materialAt(x: number, z: number, maxY: number): number {
    return this.groundAt(x, z, maxY) === null ? 0 : this.materials[this.groundTri];
  }

  /** nearest triangle hit by a ray (world space, unit `dir`), walking the grid cells along it */
  raycast(origin: THREE.Vector3, dir: THREE.Vector3, maxDist: number): { dist: number; tri: number } | null {
    const t = this.tri;
    const seen = new Set<number>();
    let best = Infinity;
    let bestTri = -1;
    const flat = Math.hypot(dir.x, dir.z);
    const step = CELL * 0.5;
    const steps = flat < 1e-3 ? 0 : Math.ceil((maxDist * flat) / step);
    for (let s = 0; s <= steps; s++) {
      const d = flat < 1e-3 ? 0 : (s * step) / flat; // distance along the ray of this sample
      if (d > best) break;
      const x = origin.x + dir.x * d;
      const z = origin.z + dir.z * d;
      for (const i of this.query(x, z, step, tmpList)) {
        if (seen.has(i)) continue;
        seen.add(i);
        const hit = rayTriangle(t, i * 9, origin, dir);
        if (hit !== null && hit < best && hit <= maxDist) {
          best = hit;
          bestTri = i;
        }
      }
    }
    return bestTri < 0 ? null : { dist: best, tri: bestTri };
  }

  /** does a wall (or column) stand within r of a person's body at (x, y feet, z)? world space */
  blocked(x: number, y: number, z: number, r: number): boolean {
    const p = _bp;
    for (const i of this.query(x, z, r + 0.1, tmpList)) {
      if (Math.abs(this.normals[i * 3 + 1]) > 0.7) continue;
      for (const h of [0.6, 1.3]) {
        closestPointOnTriangle(this.tri, i * 9, p.set(x, y + h, z), _bq);
        if (p.distanceToSquared(_bq) < r * r) return true;
      }
    }
    for (const ci of this.cylindersNear(x, z)) {
      const c = this.cylinders[ci];
      if (y + 1.8 < c.y0 || y > c.y1) continue;
      if (Math.hypot(x - c.x, z - c.z) < c.r + r) return true;
    }
    return false;
  }

  static async build(mission: LoadedMission): Promise<CollisionWorld | null> {
    const buf = await fetchGameFile(`missions/${mission.name}/tree.klz`);
    if (!buf) return null;
    const klz = parseKlz(buf);
    const resolve = linkResolver(mission, klz);
    const resolved = new Map<number, Awaited<ReturnType<typeof resolve>>>();
    const links = new Set<number>(klz.faces.map((f) => f.link));
    await Promise.all([...links].map(async (l) => resolved.set(l, await resolve(l))));
    const t0 = performance.now();
    const tri: number[] = [];
    const mats: number[] = [];
    const v = new THREE.Vector3();
    const material = (props: number) => (props >>> 24) & 0xff;
    const flip = (p: THREE.Vector3) => tri.push(p.x, p.y, -p.z); // mission local → three world
    for (const f of klz.faces) {
      const r = resolved.get(f.link);
      if (!r || f.v.some((i) => i >= r.pos.count)) continue;
      for (const i of f.v) flip(v.fromBufferAttribute(r.pos, i).applyMatrix4(r.matrix));
      mats.push(material(f.props));
    }
    const boxTris = (min: number[], max: number[], props: number, m?: THREE.Matrix4) => {
      const c: THREE.Vector3[] = [];
      for (let i = 0; i < 8; i++) {
        const p = new THREE.Vector3(i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]);
        if (m) p.applyMatrix4(m);
        c.push(p);
      }
      // 6 faces as quads (corner bit order x=1, y=2, z=4)
      for (const [a, b, cc, d] of [
        [0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3],
      ]) {
        for (const k of [a, b, cc, a, cc, d]) flip(c[k]);
        mats.push(material(props), material(props));
      }
    };
    for (const a of klz.aabbs) boxTris(a.min, a.max, a.props);
    for (const o of klz.obbs) boxTris(o.min, o.max, o.props, new THREE.Matrix4().fromArray(o.transform));
    const cylinders: CollisionWorld["cylinders"] = [];
    for (const c of klz.cylinders) {
      const r = await resolve(c.link);
      const y = r ? new THREE.Vector3().setFromMatrixPosition(r.matrix).y : -1e6;
      cylinders.push({ x: c.position[0], z: -c.position[1], r: c.radius, y0: y - 1, y1: r ? y + 8 : 1e6 });
    }
    const w = new CollisionWorld(tri, mats, cylinders);
    console.info(`kolize: ${w.tri.length / 9} trojúhelníků, ${cylinders.length} válců, ${(performance.now() - t0).toFixed(0)} ms`);
    return w;
  }
}

const tmpList: number[] = [];

/** distance along a ray to the triangle (Möller–Trumbore, both sides), or null */
function rayTriangle(t: Float32Array, o: number, org: THREE.Vector3, dir: THREE.Vector3): number | null {
  const e1x = t[o + 3] - t[o], e1y = t[o + 4] - t[o + 1], e1z = t[o + 5] - t[o + 2];
  const e2x = t[o + 6] - t[o], e2y = t[o + 7] - t[o + 1], e2z = t[o + 8] - t[o + 2];
  const px = dir.y * e2z - dir.z * e2y, py = dir.z * e2x - dir.x * e2z, pz = dir.x * e2y - dir.y * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (Math.abs(det) < 1e-9) return null;
  const inv = 1 / det;
  const sx = org.x - t[o], sy = org.y - t[o + 1], sz = org.z - t[o + 2];
  const u = (sx * px + sy * py + sz * pz) * inv;
  if (u < 0 || u > 1) return null;
  const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
  const v = (dir.x * qx + dir.y * qy + dir.z * qz) * inv;
  if (v < 0 || u + v > 1) return null;
  const d = (e2x * qx + e2y * qy + e2z * qz) * inv;
  return d > 1e-4 ? d : null;
}
const _bp = new THREE.Vector3();
const _bq = new THREE.Vector3();

/** y where a vertical line at (x, z) hits the triangle, or null */
function rayDownTriangle(t: Float32Array, o: number, x: number, z: number): number | null {
  const ax = t[o], ay = t[o + 1], az = t[o + 2];
  const bx = t[o + 3], by = t[o + 4], bz = t[o + 5];
  const cx = t[o + 6], cy = t[o + 7], cz = t[o + 8];
  const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
  if (Math.abs(d) < 1e-9) return null;
  const l1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
  const l2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
  const l3 = 1 - l1 - l2;
  if (l1 < -1e-6 || l2 < -1e-6 || l3 < -1e-6) return null;
  return l1 * ay + l2 * by + l3 * cy;
}

/** closest point on triangle (Ericson, Real-Time Collision Detection 5.1.5) */
export function closestPointOnTriangle(t: Float32Array, o: number, p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
  const a = _a.set(t[o], t[o + 1], t[o + 2]);
  const b = _b.set(t[o + 3], t[o + 4], t[o + 5]);
  const c = _c.set(t[o + 6], t[o + 7], t[o + 8]);
  _tri.set(a, b, c);
  return _tri.closestPointToPoint(p, out);
}
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _c = new THREE.Vector3();
const _tri = new THREE.Triangle();
