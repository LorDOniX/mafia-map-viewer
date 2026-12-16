// Trams ("salina") and the elevated railway ("metro"): scene2 objects of special type 8.
// They run on the check.bin rail loops (points of type 4 / 8, see lanes.ts) and wait at the stops
// (type 8). Special data (25 bytes): u8 0, u32 kind (0 tram, 1 elevated train), f32 max speed,
// f32 acceleration?, f32 ?, f32 1, f32 10000.
import * as THREE from "three";
import { fetchGameFile, type ModelTemplate } from "./assets.ts";
import { parseCheckBin } from "../formats/navigation.ts";
import { railNet, type LaneNet } from "./lanes.ts";
import type { PlacementInfo } from "./batches.ts";
import type { LoadedMission } from "./mission.ts";

const STOP_TIME = 8; // s at a stop
const GAP = 30; // m minimum distance to the vehicle in front

export interface TransitVehicle {
  name: string;
  /** 0 tram, 1 elevated train */
  kind: number;
  /** model-space bounds (for seats) */
  box: THREE.Box3;
  from: number;
  to: number;
  dist: number;
  speed: number;
  maxSpeed: number;
  accel: number;
  /** model faces against the travel direction */
  flip: boolean;
  /** height of the model origin above the rail points */
  lift: number;
  wait: number;
  lastStop: number;
  yaw: number;
  pitch: number;
  matrix: THREE.Matrix4;
  dir: THREE.Vector3;
  pos: THREE.Vector3;
}

interface Fleet {
  vehicles: TransitVehicle[];
  parts: { mesh: THREE.InstancedMesh; matrix: THREE.Matrix4 }[];
}

export class Transit {
  readonly group = new THREE.Group();
  private net: LaneNet | null = null;
  private vehicles: TransitVehicle[] = [];
  private fleets: Fleet[] = [];
  running = true;
  private readonly mission: LoadedMission;

  constructor(mission: LoadedMission) {
    this.mission = mission;
    this.group.name = "transit";
    mission.layers.objects.add(this.group);
  }

  get count() {
    return this.vehicles.length;
  }

  /** place every vehicle on the nearest rail; vehicles without a rail stay where the mission put them */
  async init(vehicles: { tpl: ModelTemplate; placement: PlacementInfo }[]) {
    if (!vehicles.length) return;
    const buf = await fetchGameFile(`missions/${this.mission.name}/check.bin`);
    const net = buf ? railNet(parseCheckBin(buf)) : null;
    this.net = net && net.pos.length ? net : null;
    const byModel = new Map<ModelTemplate, TransitVehicle[]>();
    const boxes = new Map<ModelTemplate, THREE.Box3>();
    const tmpPos = new THREE.Vector3();
    const objZ = new THREE.Vector3();
    for (const { tpl, placement } of vehicles) {
      const so = this.mission.scene2.objects.find((o) => o.name === placement.name);
      const d = so?.specialData;
      const dv = d && d.length >= 25 ? new DataView(d.buffer, d.byteOffset, d.byteLength) : null;
      const maxSpeed = THREE.MathUtils.clamp(dv ? dv.getFloat32(5, true) : 14, 5, 25) * 0.8;
      const accel = THREE.MathUtils.clamp(dv ? dv.getFloat32(9, true) : 4, 1, 8) * 0.25;
      tmpPos.setFromMatrixPosition(placement.matrix);
      objZ.set(0, 0, 1).transformDirection(placement.matrix);
      let box = boxes.get(tpl);
      if (!box) boxes.set(tpl, (box = modelBox(tpl)));
      const v: TransitVehicle = {
        name: placement.name,
        kind: dv ? dv.getUint32(1, true) : 0,
        box,
        from: -1,
        to: -1,
        dist: 0,
        speed: 0,
        maxSpeed,
        accel,
        flip: false,
        lift: 0,
        wait: 0,
        lastStop: -1,
        yaw: Math.atan2(objZ.x, objZ.z),
        pitch: 0,
        matrix: placement.matrix.clone(),
        dir: objZ.clone(),
        pos: tmpPos.clone(),
      };
      if (this.net) {
        // nearest rail point, then the segment it starts, so the vehicle keeps its spot
        let best = -1;
        let bestD = 15 * 15;
        this.net.pos.forEach((p, i) => {
          const dd = p.distanceToSquared(tmpPos);
          if (dd < bestD && this.net!.next[i].length) {
            bestD = dd;
            best = i;
          }
        });
        if (best >= 0) {
          const to = this.net.next[best][0];
          const a = this.net.pos[best];
          const b = this.net.pos[to];
          const seg = new THREE.Vector3().subVectors(b, a);
          const len = seg.length() || 1;
          v.from = best;
          v.to = to;
          v.dist = THREE.MathUtils.clamp(new THREE.Vector3().subVectors(tmpPos, a).dot(seg) / len, 0, len);
          v.flip = objZ.dot(seg) < 0;
          v.lift = tmpPos.y - (a.y + ((b.y - a.y) * v.dist) / len);
          v.lift = THREE.MathUtils.clamp(v.lift, -1, 3);
          v.speed = maxSpeed * 0.5;
        }
      }
      let list = byModel.get(tpl);
      if (!list) byModel.set(tpl, (list = []));
      list.push(v);
      this.vehicles.push(v);
    }
    for (const [tpl, list] of byModel) this.addFleet(tpl, list);
    this.update(0);
  }

  private addFleet(tpl: ModelTemplate, vehicles: TransitVehicle[]) {
    const parts: Fleet["parts"] = [];
    for (const part of tpl.parts) {
      if (part.billboardAxis !== undefined) continue;
      const lod = part.lods[0];
      if (!lod) continue;
      const mesh = new THREE.InstancedMesh(lod.geometry, lod.materials.length === 1 ? lod.materials[0] : lod.materials, vehicles.length);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.userData.transit = tpl.name;
      this.group.add(mesh);
      parts.push({ mesh, matrix: part.matrix });
    }
    this.fleets.push({ vehicles, parts });
  }

  update(dt: number) {
    if (!this.vehicles.length) return;
    dt = Math.min(dt, 0.1);
    const net = this.net;
    if (net && this.running && dt > 0) this.drive(net, dt);
    const m = new THREE.Matrix4();
    for (const f of this.fleets) {
      for (const part of f.parts) {
        f.vehicles.forEach((v, k) => part.mesh.setMatrixAt(k, m.multiplyMatrices(v.matrix, part.matrix)));
        part.mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  private drive(net: LaneNet, dt: number) {
    const P = net.pos;
    const rel = new THREE.Vector3();
    for (const v of this.vehicles) {
      if (v.from < 0) continue;
      let limit = v.maxSpeed;
      // vehicle in front on the same rail
      for (const o of this.vehicles) {
        if (o === v) continue;
        rel.subVectors(o.pos, v.pos);
        const ahead = rel.dot(v.dir);
        if (ahead <= 0 || ahead > GAP + 40) continue;
        if (rel.lengthSq() - ahead * ahead > 9) continue;
        limit = Math.min(limit, Math.max(0, (ahead - GAP) * 0.5));
      }
      // stops: brake towards a stop point ahead, wait, go on
      if (v.wait > 0) {
        v.wait -= dt;
        limit = 0;
      } else if (net.stop[v.to] && v.to !== v.lastStop) {
        const left = P[v.from].distanceTo(P[v.to]) - v.dist;
        limit = Math.min(limit, Math.max(0.8, Math.sqrt(2 * 1.2 * Math.max(0, left))));
        if (left < 1) {
          v.wait = STOP_TIME;
          v.lastStop = v.to;
          v.speed = 0;
        }
      }
      v.speed += THREE.MathUtils.clamp(limit - v.speed, -3 * dt, v.accel * dt);
      v.speed = Math.max(0, v.speed);
      v.dist += v.speed * dt;
      for (let guard = 0; guard < 8; guard++) {
        const len = P[v.from].distanceTo(P[v.to]);
        if (v.dist < len) break;
        const n = net.next[v.to];
        if (!n.length) break;
        v.dist -= len;
        v.from = v.to;
        v.to = n[0];
      }
      const a = P[v.from];
      const b = P[v.to];
      const len = a.distanceTo(b) || 0.001;
      const t = Math.min(v.dist / len, 1);
      v.pos.lerpVectors(a, b, t);
      v.pos.y += v.lift;
      const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
      const yaw = Math.atan2(dx, dz);
      const pitch = Math.atan2(dy, Math.hypot(dx, dz));
      const k = Math.min(1, dt * 3);
      v.yaw += Math.atan2(Math.sin(yaw - v.yaw), Math.cos(yaw - v.yaw)) * k;
      v.pitch += (pitch - v.pitch) * k;
      v.dir.set(Math.sin(v.yaw), 0, Math.cos(v.yaw));
      const e = new THREE.Euler(-v.pitch * (v.flip ? -1 : 1), v.yaw + (v.flip ? Math.PI : 0), 0, "YXZ");
      v.matrix.makeRotationFromEuler(e).setPosition(v.pos);
    }
  }

  /** vehicle by index (riding) */
  vehicle(i: number): TransitVehicle | null {
    return this.vehicles[i] ?? null;
  }

  /** index of the moving vehicle nearest to a mission-space point */
  nearest(p: THREE.Vector3): number {
    let best = -1;
    let bestD = Infinity;
    this.vehicles.forEach((v, i) => {
      const d = v.pos.distanceToSquared(p) + (v.from < 0 ? 1e12 : 0);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  }

  /** metres along the rail to the next stop (null when none within 5 km) */
  nextStop(i: number): number | null {
    const v = this.vehicles[i];
    const net = this.net;
    if (!v || !net || v.from < 0) return null;
    const P = net.pos;
    let d = P[v.from].distanceTo(P[v.to]) - v.dist;
    let at = v.to;
    for (let guard = 0; guard < 2000 && d < 5000; guard++) {
      if (net.stop[at] && at !== v.lastStop) return Math.max(0, d);
      const n = net.next[at];
      if (!n.length) return null;
      d += P[at].distanceTo(P[n[0]]);
      at = n[0];
    }
    return null;
  }

  dispose() {
    for (const f of this.fleets) for (const p of f.parts) p.mesh.dispose();
    this.group.removeFromParent();
  }
}

/** bounds of a model's visible parts in model space */
function modelBox(tpl: ModelTemplate): THREE.Box3 {
  const box = new THREE.Box3();
  const b = new THREE.Box3();
  for (const part of tpl.parts) {
    if (part.billboardAxis !== undefined) continue;
    const g = part.lods[0]?.geometry;
    if (!g) continue;
    g.boundingBox ?? g.computeBoundingBox();
    box.union(b.copy(g.boundingBox!).applyMatrix4(part.matrix));
  }
  if (box.isEmpty()) box.set(new THREE.Vector3(-1.2, 0, -6), new THREE.Vector3(1.2, 3.2, 6));
  return box;
}
