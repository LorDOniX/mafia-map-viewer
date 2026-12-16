// Loose physical props – scene2 special type 35: crates (bedna*), railings (zabradl*), mailboxes (9mail*),
// cans, fence boards. The player's car knocks them over and sends them flying, walking into one gives it
// a kick; stacked crates fall when the one below goes.
// Special data (31 B): u8 2, u8 1, f32 1, f32 1, f32 mass kg (15–60), f32 friction 0.5, f32 0.01,
// u32 kind (1 crate, 2 / 4 mailbox, railing), u8 1, u32 sound / material id (14, 21, 22).
// A light-weight rigid body each: gravity, the ground from the collision world, the other props as
// boxes to stand on, tumbling while in the air and settling on its nearest face once it slows down.
// Physics run in three.js world space; the mesh lives under the (z-mirrored) mission root.
import * as THREE from "three";
import type { ModelTemplate } from "./assets.ts";
import type { PlacementInfo } from "./batches.ts";
import type { CollisionWorld } from "./collision.ts";

export interface PropDef {
  tpl: ModelTemplate;
  placement: PlacementInfo;
  data: Uint8Array | null;
}

interface Prop {
  name: string;
  group: THREE.Group;
  mass: number;
  /** model-space box */
  box: THREE.Box3;
  /** initial world matrix (z mirror · placement) and its box centre */
  start: THREE.Matrix4;
  c0: THREE.Vector3;
  /** current world centre, rotation since the start, velocities */
  c: THREE.Vector3;
  q: THREE.Quaternion;
  v: THREE.Vector3;
  w: THREE.Vector3;
  awake: boolean;
  /** seconds since it was last hit (a prop that never quite settles goes to sleep after a while) */
  age: number;
  /** horizontal capsule: half length along the long axis + radius (world, updated when it moves) */
  half: number;
  radius: number;
  axis: THREE.Vector3;
  /** lowest / highest point relative to c */
  low: number;
  high: number;
  moved: boolean;
}

const G = 9.81;
const FLIP = new THREE.Matrix4().makeScale(1, 1, -1);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _corners = Array.from({ length: 8 }, () => new THREE.Vector3());

/** closest points of two segments (Ericson 5.1.9), returns squared distance; out = point on the first */
function segSeg(p1: THREE.Vector3, q1: THREE.Vector3, p2: THREE.Vector3, q2: THREE.Vector3, out1: THREE.Vector3, out2: THREE.Vector3): number {
  const d1 = _sa.subVectors(q1, p1), d2 = _sb.subVectors(q2, p2), r = _sc.subVectors(p1, p2);
  const a = d1.dot(d1), e = d2.dot(d2), f = d2.dot(r);
  let s = 0, t = 0;
  if (a < 1e-9 && e < 1e-9) s = t = 0;
  else if (a < 1e-9) t = THREE.MathUtils.clamp(f / e, 0, 1);
  else {
    const c = d1.dot(r);
    if (e < 1e-9) s = THREE.MathUtils.clamp(-c / a, 0, 1);
    else {
      const b = d1.dot(d2), den = a * e - b * b;
      s = den > 1e-9 ? THREE.MathUtils.clamp((b * f - c * e) / den, 0, 1) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = THREE.MathUtils.clamp(-c / a, 0, 1); }
      else if (t > 1) { t = 1; s = THREE.MathUtils.clamp((b - c) / a, 0, 1); }
    }
  }
  out1.copy(p1).addScaledVector(d1, s);
  out2.copy(p2).addScaledVector(d2, t);
  return out1.distanceToSquared(out2);
}
const _sa = new THREE.Vector3(), _sb = new THREE.Vector3(), _sc = new THREE.Vector3();

export class Props {
  readonly group = new THREE.Group();
  private readonly list: Prop[] = [];
  private world: CollisionWorld | null = null;
  private readonly prevWalker = new THREE.Vector3();
  private hasPrevWalker = false;

  constructor(parent: THREE.Object3D) {
    this.group.name = "props";
    parent.add(this.group);
  }

  get count() {
    return this.list.length;
  }

  get moved() {
    return this.list.filter((p) => p.moved).length;
  }

  init(defs: PropDef[], world: CollisionWorld | null) {
    this.world = world;
    for (const d of defs) this.list.push(this.build(d));
  }

  setWorld(world: CollisionWorld | null) {
    this.world = world;
  }

  private build({ tpl, placement, data }: PropDef): Prop {
    const group = new THREE.Group();
    group.name = placement.name;
    group.matrixAutoUpdate = false;
    group.matrix.copy(placement.matrix);
    group.userData.placement = placement;
    const box = new THREE.Box3();
    for (const part of tpl.parts) {
      if (part.billboardAxis !== undefined || /wcol/i.test(part.name)) continue;
      const lod = part.lods[0];
      if (!lod) continue;
      const mesh = new THREE.Mesh(lod.geometry, lod.materials.length === 1 ? lod.materials[0] : lod.materials);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(part.matrix);
      mesh.name = part.name;
      group.add(mesh);
      lod.geometry.boundingBox ?? lod.geometry.computeBoundingBox();
      box.union(_box.copy(lod.geometry.boundingBox!).applyMatrix4(part.matrix));
    }
    if (box.isEmpty()) box.set(new THREE.Vector3(-0.3, 0, -0.3), new THREE.Vector3(0.3, 0.6, 0.3));
    this.group.add(group);
    let mass = 30;
    if (data && data.length >= 14) {
      const m = new DataView(data.buffer, data.byteOffset, data.byteLength).getFloat32(10, true);
      if (m > 0.5 && m < 5000) mass = m;
    }
    const start = new THREE.Matrix4().multiplyMatrices(FLIP, placement.matrix);
    const c0 = box.getCenter(new THREE.Vector3()).applyMatrix4(start);
    const p: Prop = {
      name: placement.name,
      group,
      mass,
      box,
      start,
      c0,
      c: c0.clone(),
      q: new THREE.Quaternion(),
      v: new THREE.Vector3(),
      w: new THREE.Vector3(),
      awake: false,
      age: 0,
      half: 0,
      radius: 0.3,
      axis: new THREE.Vector3(1, 0, 0),
      low: 0,
      high: 0,
      moved: false,
    };
    this.shape(p);
    return p;
  }

  /** world matrix of the prop now */
  private worldMatrix(p: Prop, out: THREE.Matrix4): THREE.Matrix4 {
    // T(c) · Q · T(-c0) · start
    out.makeRotationFromQuaternion(p.q);
    out.setPosition(_v.copy(p.c0).applyQuaternion(p.q).negate().add(p.c));
    return out.multiply(p.start);
  }

  /** capsule + vertical extent from the rotated box */
  private shape(p: Prop) {
    const m = this.worldMatrix(p, _m);
    const b = p.box;
    let i = 0;
    for (const x of [b.min.x, b.max.x]) for (const y of [b.min.y, b.max.y]) for (const z of [b.min.z, b.max.z]) _corners[i++].set(x, y, z).applyMatrix4(m);
    let low = Infinity, high = -Infinity;
    for (const c of _corners) {
      low = Math.min(low, c.y - p.c.y);
      high = Math.max(high, c.y - p.c.y);
    }
    p.low = low;
    p.high = high;
    // horizontal extent along the box's two horizontal-most axes
    const ax = _v.setFromMatrixColumn(m, 0).multiplyScalar((b.max.x - b.min.x) / 2);
    const ay = _w.setFromMatrixColumn(m, 1).multiplyScalar((b.max.y - b.min.y) / 2);
    const az = _p.setFromMatrixColumn(m, 2).multiplyScalar((b.max.z - b.min.z) / 2);
    const flat = [ax, ay, az].map((a) => ({ a: a.clone().setY(0), len: Math.hypot(a.x, a.z) })).sort((u, w) => w.len - u.len);
    p.radius = Math.max(0.2, flat[1].len);
    p.half = Math.max(0, flat[0].len - p.radius);
    if (flat[0].len > 1e-4) p.axis.copy(flat[0].a).normalize();
  }

  private apply(p: Prop) {
    this.worldMatrix(p, _m);
    p.group.matrix.multiplyMatrices(FLIP, _m);
    p.group.matrixWorldNeedsUpdate = true;
  }

  /** wake a prop with an impulse at world point `at` (velocity change dv) */
  private hit(p: Prop, dv: THREE.Vector3, spin: number) {
    p.v.add(dv);
    // tumble about the horizontal axis across the push
    _v.set(dv.z, 0, -dv.x);
    if (_v.lengthSq() > 1e-6) p.w.addScaledVector(_v.normalize(), spin);
    p.awake = true;
    p.moved = true;
    p.age = 0;
    // whatever stood on it falls too
    for (const o of this.list) if (o !== p && !o.awake && o.c.y > p.c.y + 0.2 && Math.hypot(o.c.x - p.c.x, o.c.z - p.c.z) < p.radius + p.half + o.radius) o.awake = true;
  }

  /**
   * car: world position, heading (forward = sin h, cos h), speed m/s, length; returns the speed factor the
   * car keeps after what it hit this frame (1 = nothing)
   */
  update(dt: number, car: { pos: THREE.Vector3; heading: number; speed: number; length: number } | null, walker: THREE.Vector3 | null): number {
    dt = Math.min(dt, 0.05);
    let keep = 1;
    if (car) {
      const fwd = _fw.set(Math.sin(car.heading), 0, Math.cos(car.heading));
      const half = car.length / 2 - 0.9;
      const a = _ca.copy(car.pos).addScaledVector(fwd, -half).setY(0);
      const b = _cb.copy(car.pos).addScaledVector(fwd, half).setY(0);
      const vel = _cv.copy(fwd).multiplyScalar(car.speed);
      for (const p of this.list) {
        if (Math.abs(p.c.x - car.pos.x) > 8 || Math.abs(p.c.z - car.pos.z) > 8) continue;
        if (p.c.y + p.low > car.pos.y + 1.6 || p.c.y + p.high < car.pos.y - 0.3) continue;
        const pa = _pa.copy(p.c).addScaledVector(p.axis, -p.half).setY(0);
        const pb = _pb.copy(p.c).addScaledVector(p.axis, p.half).setY(0);
        const d2 = segSeg(a, b, pa, pb, _x1, _x2);
        const reach = 0.95 + p.radius;
        if (d2 > reach * reach) continue;
        const n = _n.subVectors(_x2, _x1);
        const d = Math.sqrt(d2);
        if (d > 1e-4) n.divideScalar(d);
        else n.copy(fwd);
        const rel = vel.dot(n) - p.v.dot(n);
        // push it out of the car first
        p.c.addScaledVector(n, reach - d);
        if (rel > 0.3) {
          // a ~1100 kg car against a few kg: the prop leaves a bit faster than the car, and jumps
          const share = (1.15 * 1100) / (1100 + p.mass);
          const dv = _dv.copy(n).multiplyScalar(rel * share).addScaledVector(vel, 0.15);
          dv.y += Math.min(3.5, 0.15 * Math.abs(car.speed) + 0.5);
          this.hit(p, dv, Math.min(8, (rel * 1.2) / Math.max(0.3, p.radius + p.half * 0.5)));
          keep *= 1 - (0.5 * p.mass) / (p.mass + 1100);
        } else {
          p.awake = true;
          p.moved = true;
        }
      }
    }
    if (walker) {
      if (this.hasPrevWalker && dt > 0) {
        const vel = _cv.subVectors(walker, this.prevWalker).divideScalar(Math.max(dt, 1e-3)).setY(0);
        for (const p of this.list) {
          if (Math.abs(p.c.x - walker.x) > 4 || Math.abs(p.c.z - walker.z) > 4) continue;
          if (p.c.y + p.low > walker.y + 1.2 || p.c.y + p.high < walker.y) continue;
          const pa = _pa.copy(p.c).addScaledVector(p.axis, -p.half).setY(0);
          const pb = _pb.copy(p.c).addScaledVector(p.axis, p.half).setY(0);
          _ca.copy(walker).setY(0);
          const d2 = segSeg(_ca, _ca, pa, pb, _x1, _x2);
          const reach = 0.35 + p.radius;
          if (d2 > reach * reach) continue;
          const n = _n.subVectors(_x2, _x1).setY(0);
          if (n.lengthSq() < 1e-8) continue;
          n.normalize();
          const rel = vel.dot(n) - p.v.dot(n);
          if (rel > 0.5 && p.mass < 80) {
            // a kick: light things fly, heavy ones only slide
            const dv = _dv.copy(n).multiplyScalar((rel * 2.2 * 30) / (30 + p.mass));
            dv.y += 1.2 * (30 / (30 + p.mass));
            this.hit(p, dv, (rel * 2) / Math.max(0.3, p.radius));
          }
        }
      }
      this.prevWalker.copy(walker);
      this.hasPrevWalker = true;
    } else this.hasPrevWalker = false;

    for (const p of this.list) if (p.awake) this.step(p, dt);
    this.separate();
    return keep;
  }

  /** top of whatever is under (x, z) up to y: the collision world and the props that rest there */
  private supportAt(p: Prop, x: number, z: number, maxY: number): number | null {
    let best = this.world?.groundAt(x, z, maxY) ?? null;
    for (const o of this.list) {
      if (o === p) continue;
      const top = o.c.y + o.high;
      if (top > maxY || (best !== null && top <= best)) continue;
      const pa = _pa.copy(o.c).addScaledVector(o.axis, -o.half).setY(0);
      const pb = _pb.copy(o.c).addScaledVector(o.axis, o.half).setY(0);
      _ca.set(x, 0, z);
      if (segSeg(_ca, _ca, pa, pb, _x1, _x2) < (o.radius * 0.9) ** 2) best = top;
    }
    return best;
  }

  private step(p: Prop, dt: number) {
    p.age += dt;
    if (p.age > 12 && p.v.lengthSq() < 0.25) {
      p.awake = false;
      p.v.set(0, 0, 0);
      p.w.set(0, 0, 0);
      return;
    }
    p.v.y -= G * dt;
    p.c.addScaledVector(p.v, dt);
    const wl = p.w.length();
    if (wl > 1e-5) p.q.premultiply(_q.setFromAxisAngle(_v.copy(p.w).divideScalar(wl), wl * dt)).normalize();
    this.shape(p);
    const ground = this.supportAt(p, p.c.x, p.c.z, p.c.y + p.low + 0.6);
    let onGround = false;
    if (ground === null) {
      if (p.c.y < p.c0.y - 60) {
        // fell off the world → back to where it stood
        p.c.copy(p.c0);
        p.q.identity();
        p.v.set(0, 0, 0);
        p.w.set(0, 0, 0);
      }
    } else if (p.c.y + p.low <= ground + 0.01) {
      p.c.y = ground - p.low;
      if (p.v.y < 0) p.v.y = p.v.y < -2 ? -p.v.y * 0.25 : 0;
      onGround = true;
    }
    if (onGround) {
      const f = Math.max(0, 1 - 5 * dt);
      p.v.x *= f;
      p.v.z *= f;
      p.w.multiplyScalar(Math.max(0, 1 - 4 * dt));
      // settle on the face that points down most
      if (p.v.lengthSq() < 1 && p.w.lengthSq() < 4) {
        this.worldMatrix(p, _m2);
        let best = _v.set(0, 1, 0), bestDot = -1;
        for (let k = 0; k < 3; k++) {
          const a = _w.setFromMatrixColumn(_m2, k).normalize();
          const d = Math.abs(a.y);
          if (d > bestDot) {
            bestDot = d;
            best = _axis.copy(a).multiplyScalar(Math.sign(a.y) || 1);
          }
        }
        const align = _q.setFromUnitVectors(best, _up);
        const angle = 2 * Math.acos(Math.min(1, Math.abs(align.w)));
        if (angle > 0.01) p.q.premultiply(_q2.identity().slerp(align, Math.min(1, 6 * dt))).normalize();
        else if (p.v.lengthSq() < 0.01 && p.w.lengthSq() < 0.01) {
          p.awake = false;
          p.v.set(0, 0, 0);
          p.w.set(0, 0, 0);
        }
        this.shape(p);
        const g2 = this.supportAt(p, p.c.x, p.c.z, p.c.y + p.low + 0.6);
        if (g2 !== null && p.c.y + p.low < g2) p.c.y = g2 - p.low;
      }
    }
    this.apply(p);
  }

  /** moving props push each other apart (horizontal capsules) */
  private separate() {
    for (const p of this.list) {
      if (!p.awake) continue;
      for (const o of this.list) {
        if (o === p || Math.abs(o.c.x - p.c.x) > 6 || Math.abs(o.c.z - p.c.z) > 6) continue;
        if (o.c.y + o.low > p.c.y + p.high - 0.05 || p.c.y + p.low > o.c.y + o.high - 0.05) continue; // stacked
        const pa = _pa.copy(p.c).addScaledVector(p.axis, -p.half).setY(0);
        const pb = _pb.copy(p.c).addScaledVector(p.axis, p.half).setY(0);
        const oa = _ca.copy(o.c).addScaledVector(o.axis, -o.half).setY(0);
        const ob = _cb.copy(o.c).addScaledVector(o.axis, o.half).setY(0);
        const d2 = segSeg(pa, pb, oa, ob, _x1, _x2);
        const r = (p.radius + o.radius) * 0.85;
        if (d2 >= r * r) continue;
        const d = Math.sqrt(d2);
        const n = _n.subVectors(_x2, _x1);
        if (d > 1e-4) n.divideScalar(d);
        else n.set(1, 0, 0);
        const total = p.mass + o.mass;
        const push = r - d;
        p.c.addScaledVector(n, (-push * o.mass) / total);
        o.c.addScaledVector(n, (push * p.mass) / total);
        const rel = p.v.dot(n) - o.v.dot(n);
        if (rel > 0) {
          const j = (1.3 * rel) / total;
          p.v.addScaledVector(n, -j * o.mass);
          o.v.addScaledVector(n, j * p.mass);
          if (!o.awake && rel > 0.4) this.hit(o, _dv.set(0, 0, 0), rel * 0.5);
          o.awake = true;
          o.moved = true;
        }
        this.apply(o);
      }
    }
  }

  /** everything back where the map has it */
  reset() {
    for (const p of this.list) {
      p.c.copy(p.c0);
      p.q.identity();
      p.v.set(0, 0, 0);
      p.w.set(0, 0, 0);
      p.awake = false;
      p.moved = false;
      this.shape(p);
      this.apply(p);
    }
  }

  dispose() {
    this.group.removeFromParent();
  }
}

const _box = new THREE.Box3();
const _fw = new THREE.Vector3();
const _ca = new THREE.Vector3();
const _cb = new THREE.Vector3();
const _cv = new THREE.Vector3();
const _pa = new THREE.Vector3();
const _pb = new THREE.Vector3();
const _x1 = new THREE.Vector3();
const _x2 = new THREE.Vector3();
const _n = new THREE.Vector3();
const _dv = new THREE.Vector3();
const _axis = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _q2 = new THREE.Quaternion();
