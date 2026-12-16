// Sector + portal visibility, the way the game culls its interiors. scene.4ds frames of type Sector are
// rooms / tunnels / halls: a closed hull (world space) and portals – the openings (doors, windows, ends of a
// tunnel) as polygons with a plane whose normal points into the sector. Two neighbouring rooms each store
// the same opening, an opening stored only once leads outdoors.
// Every frame: the camera's sector (point in hull), then through the portals in the view frustum to the
// sectors behind them (a few steps deep). Interiors that cannot be seen are hidden, and from inside a room
// with no visible opening the whole outdoor city is hidden as well.
// What belongs to a sector: scene.4ds frames under it and scene2 objects parented to it (PlacementInfo.sector);
// merge.ts keeps them in their own chunks, here they move into one group per sector and layer.
import * as THREE from "three";
import { FrameType, type Frame4DS } from "../formats/fourds.ts";
import type { LoadedMission } from "./mission.ts";

interface Portal {
  /** world space */
  sphere: THREE.Sphere;
  /** world space, positive side = inside sector `a` */
  plane: THREE.Plane;
  /** the two sides: sector names, "" = outdoors */
  a: string;
  b: string;
}

interface Sector {
  name: string;
  /** hull triangles in world space (9 floats each) */
  tri: Float32Array;
  box: THREE.Box3;
  groups: THREE.Group[];
  portals: Portal[];
}

const OUTDOORS = "";

export class SectorCulling {
  private sectors = new Map<string, Sector>();
  private outdoorGroups: THREE.Group[] = [];
  private outdoorPortals: Portal[] = [];
  private readonly frustum = new THREE.Frustum();
  private readonly pv = new THREE.Matrix4();
  /** the visible set of the last update (for the status line) */
  visible = new Set<string>();
  cameraSector = OUTDOORS;
  enabled = true;

  constructor(mission: LoadedMission) {
    const tpl = mission.sceneModel;
    if (!tpl) return;
    const root = mission.root;
    root.updateMatrixWorld(true);
    const toWorld = root.matrixWorld;
    const v = new THREE.Vector3();
    const raw: { f: Frame4DS; s: Sector }[] = [];
    for (const f of tpl.raw.frames) {
      if (f.type !== FrameType.Sector || !f.hull) continue;
      const { vertices: vs, indices: idx } = f.hull;
      const tri = new Float32Array(idx.length * 3);
      const box = new THREE.Box3();
      for (let i = 0; i < idx.length; i++) {
        v.set(vs[idx[i] * 3], vs[idx[i] * 3 + 1], vs[idx[i] * 3 + 2]).applyMatrix4(toWorld);
        tri.set([v.x, v.y, v.z], i * 3);
        box.expandByPoint(v);
      }
      const s: Sector = { name: f.name.toLowerCase(), tri, box, groups: [], portals: [] };
      this.sectors.set(s.name, s);
      raw.push({ f, s });
    }
    if (!this.sectors.size) return;
    // portals: pair the openings two sectors share, the rest lead outdoors
    const list: { owner: string; sphere: THREE.Sphere; plane: THREE.Plane; used: boolean }[] = [];
    for (const { f, s } of raw)
      for (const p of f.portals ?? []) {
        const pts: THREE.Vector3[] = [];
        for (let i = 0; i < p.vertices.length; i += 3) pts.push(new THREE.Vector3(p.vertices[i], p.vertices[i + 1], p.vertices[i + 2]).applyMatrix4(toWorld));
        if (!pts.length) continue;
        const plane = new THREE.Plane(new THREE.Vector3(p.plane[0], p.plane[1], p.plane[2]), p.plane[3]).applyMatrix4(toWorld);
        list.push({ owner: s.name, sphere: new THREE.Sphere().setFromPoints(pts), plane, used: false });
      }
    for (const p of list) {
      if (p.used) continue;
      p.used = true;
      const twin = list.find((q) => !q.used && q.owner !== p.owner && q.sphere.center.distanceTo(p.sphere.center) < 0.6 && Math.abs(q.sphere.radius - p.sphere.radius) < 0.6);
      if (twin) twin.used = true;
      const portal: Portal = { sphere: p.sphere, plane: p.plane, a: p.owner, b: twin ? twin.owner : OUTDOORS };
      this.sectors.get(portal.a)!.portals.push(portal);
      if (portal.b) this.sectors.get(portal.b)!.portals.push(portal);
      else this.outdoorPortals.push(portal);
    }
    // the meshes: one group per sector and layer (+ one for outdoors), chunks and single-sector batches
    for (const layer of [mission.layers.scene4ds, mission.layers.objects, mission.layers.cache]) {
      const groupOf = new Map<string, THREE.Group>();
      const group = (sector: string) => {
        let g = groupOf.get(sector);
        if (!g) {
          g = new THREE.Group();
          g.name = sector ? `sektor ${sector}` : "venku";
          layer.add(g);
          groupOf.set(sector, g);
          if (sector) this.sectors.get(sector)?.groups.push(g);
          else this.outdoorGroups.push(g);
        }
        return g;
      };
      for (const c of mission.chunks) if (c.mesh.parent === layer) group(c.sector && this.sectors.has(c.sector) ? c.sector : OUTDOORS).add(c.mesh);
      for (const b of mission.batches) {
        if (b.merged || !b.meshes.length || b.meshes[0].parent !== layer) continue;
        const s = b.placements[0].sector;
        if (!b.placements.every((p) => p.sector === s)) continue; // in- and outdoors: stays
        const g = group(s && this.sectors.has(s) ? s : OUTDOORS);
        for (const m of b.meshes) g.add(m);
      }
    }
  }

  get count() {
    return this.sectors.size;
  }

  /** is p (world space) inside the sector's hull? ray up, odd number of hits */
  private inside(s: Sector, p: THREE.Vector3): boolean {
    if (!s.box.containsPoint(p)) return false;
    let hits = 0;
    const t = s.tri;
    // a tiny odd offset: a ray exactly along a shared edge would count both triangles
    const px = p.x + 1.37e-4;
    const pz = p.z + 2.91e-4;
    for (let o = 0; o < t.length; o += 9) {
      // vertical ray (x, z fixed) against the triangle's xz projection
      const ax = t[o], az = t[o + 2], bx = t[o + 3], bz = t[o + 5], cx = t[o + 6], cz = t[o + 8];
      const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
      if (Math.abs(d) < 1e-9) continue;
      const l1 = ((bz - cz) * (px - cx) + (cx - bx) * (pz - cz)) / d;
      const l2 = ((cz - az) * (px - cx) + (ax - cx) * (pz - cz)) / d;
      const l3 = 1 - l1 - l2;
      if (l1 < 0 || l2 < 0 || l3 < 0) continue;
      const y = l1 * t[o + 1] + l2 * t[o + 4] + l3 * t[o + 7];
      if (y > p.y) hits++;
    }
    return hits % 2 === 1;
  }

  update(camera: THREE.Camera) {
    if (!this.sectors.size) return;
    if (!this.enabled) {
      for (const s of this.sectors.values()) for (const g of s.groups) g.visible = true;
      for (const g of this.outdoorGroups) g.visible = true;
      return;
    }
    const cam = camera.position;
    let here = OUTDOORS;
    for (const s of this.sectors.values())
      if (this.inside(s, cam)) {
        here = s.name;
        break;
      }
    this.cameraSector = here;
    this.pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.pv);
    // through the openings in view, a few rooms deep
    const seen = new Set<string>([here]);
    let front = [here];
    for (let depth = 0; depth < 6 && front.length; depth++) {
      const next: string[] = [];
      for (const name of front) {
        const portals = name ? this.sectors.get(name)!.portals : this.outdoorPortals;
        for (const p of portals) {
          const other = p.a === name ? p.b : p.a;
          if (seen.has(other)) continue;
          // an opening right at the camera always counts (standing in a doorway)
          if (p.sphere.distanceToPoint(cam) > 0.5 && !this.frustum.intersectsSphere(p.sphere)) continue;
          // from the camera's own sector: only openings seen from the right side
          if (depth === 0) {
            const side = p.plane.distanceToPoint(cam);
            if (other === p.a ? side > 0.3 : side < -0.3) continue;
          }
          // outdoors → interiors: only nearby openings (rooms 300 m away are hardly a few pixels)
          if (!name && p.sphere.center.distanceTo(cam) > 300) continue;
          seen.add(other);
          next.push(other);
        }
      }
      front = next;
    }
    this.visible = seen;
    for (const s of this.sectors.values()) for (const g of s.groups) g.visible = seen.has(s.name);
    for (const g of this.outdoorGroups) g.visible = seen.has(OUTDOORS);
  }

  dispose() {
    this.enabled = false;
  }
}
