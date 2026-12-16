// Drivable car: arcade physics on the tree.klz collision world (same data as walking).
//   W / ↑ throttle · S / ↓ brake, then reverse · A D / ← → steer · Space handbrake · R put back on the wheels
//   H horn · O repair
// Performance + gearbox per car from tables/vehicles.bin (power / mass → top speed and acceleration);
// crashes dent the body (vertices pushed in around the impact), break windows / lamps (texture 2ft19 /
// 2csvetla) and add damage: from 50 % the engine smokes and loses power, at 100 % it dies.
// Physics run in three.js world space; the model is drawn under the mission root (mirrored Z),
// so it looks exactly like the game's cars (model forward = +z, wheels = frames WHL0/WHR0 front, WHL1/WHR1 rear).
import * as THREE from "three";
import { CollisionWorld, closestPointOnTriangle } from "../world/collision.ts";
import type { ModelTemplate } from "../world/assets.ts";
import type { FlyControls } from "./fly.ts";

const GRAVITY = 22;
const MAX_REVERSE = 8;
const BRAKE = 14;
const ROLL_DRAG = 1.2;
const CLIMB = 0.6; // max step a wheel can climb (kerbs)
const SUBSTEP = 1 / 60;

export interface CarSpec {
  /** m/s */
  maxSpeed: number;
  /** m/s² from standstill */
  accel: number;
  gears: number;
}
export const DEFAULT_SPEC: CarSpec = { maxSpeed: 33, accel: 6.5, gears: 4 };

/** top speed + acceleration from the game's power and mass (tuned so a Bolt Ace does ~70 km/h, a Falconer ~100, racers ~190) */
export function specFromVehicle(power: number, mass: number, gears: number): CarSpec {
  const ratio = (power / Math.max(300, mass)) * 1000;
  if (!(ratio > 0)) return DEFAULT_SPEC;
  const kmh = THREE.MathUtils.clamp(16 * Math.sqrt(ratio), 55, 190);
  return { maxSpeed: kmh / 3.6, accel: THREE.MathUtils.clamp(2.5 + ratio * 0.06, 3.5, 9), gears: THREE.MathUtils.clamp(Math.round(gears) || 4, 2, 5) };
}

interface GlassPiece {
  group: number;
  /** model space centre */
  centre: THREE.Vector3;
  lamp: boolean;
  broken: boolean;
}
interface BodyMesh {
  mesh: THREE.Mesh;
  /** part → model space and back */
  matrix: THREE.Matrix4;
  inv: THREE.Matrix4;
  original: THREE.BufferGeometry;
  originalMaterial: THREE.Material | THREE.Material[];
  /** own copy of the vertices once dented */
  dented: THREE.BufferGeometry | null;
  glass: GlassPiece[];
}
const BROKEN = new THREE.MeshBasicMaterial({ visible: false });

/** own, deformable copy of a (possibly interleaved) geometry */
function copyGeometry(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  for (const [name, a] of Object.entries(src.attributes)) {
    const n = a.count, size = a.itemSize;
    const arr = new Float32Array(n * size);
    for (let i = 0; i < n; i++) for (let k = 0; k < size; k++) arr[i * size + k] = a.getComponent(i, k);
    g.setAttribute(name, new THREE.BufferAttribute(arr, size));
  }
  g.setIndex(src.index);
  for (const gr of src.groups) g.addGroup(gr.start, gr.count, gr.materialIndex);
  return g;
}

interface WheelPart {
  mesh: THREE.Mesh;
  base: THREE.Matrix4;
  front: boolean;
  radius: number;
}

/** car mesh under the mission root (mirrored space) */
class CarBody {
  readonly group = new THREE.Group();
  readonly wheels: WheelPart[] = [];
  /** model space extents */
  readonly box = new THREE.Box3();
  frontZ = 1.6;
  rearZ = -1.6;
  halfTrack = 0.75;
  wheelRadius = 0.4;
  readonly bodies: BodyMesh[] = [];
  /** model space: where the engine smokes */
  readonly smokePoint = new THREE.Vector3();

  readonly tpl: ModelTemplate;

  constructor(tpl: ModelTemplate) {
    this.tpl = tpl;
    this.group.name = `auto ${tpl.name}`;
    this.group.matrixAutoUpdate = false;
    const fz: number[] = [];
    const rz: number[] = [];
    const xs: number[] = [];
    const p = new THREE.Vector3();
    for (const part of tpl.parts) {
      if (part.billboardAxis !== undefined) continue;
      const lod = part.lods[0];
      if (!lod) continue;
      const mesh = new THREE.Mesh(lod.geometry, lod.materials.length === 1 ? lod.materials[0] : lod.materials);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(part.matrix);
      mesh.frustumCulled = false;
      this.group.add(mesh);
      lod.geometry.computeBoundingBox();
      const bb = lod.geometry.boundingBox!.clone().applyMatrix4(part.matrix);
      const wheel = /^wh[lr](\d)/i.exec(part.name);
      if (wheel) {
        const radius = Math.max(0.2, (bb.max.y - bb.min.y) / 2);
        const front = wheel[1] === "0";
        this.wheels.push({ mesh, base: part.matrix.clone(), front, radius });
        p.setFromMatrixPosition(part.matrix);
        (front ? fz : rz).push(p.z);
        xs.push(Math.abs(p.x));
        this.wheelRadius = radius;
      }
      if (!/^(glass|window|light|billboard)/i.test(part.name)) this.box.union(bb);
      if (!wheel) this.bodies.push(this.bodyMesh(mesh, part.matrix, lod.geometry, lod.materials));
    }
    if (this.box.isEmpty()) this.box.set(new THREE.Vector3(-0.9, 0, -2.2), new THREE.Vector3(0.9, 1.6, 2.2));
    const avg = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
    if (fz.length) this.frontZ = avg(fz);
    else this.frontZ = this.box.max.z - 0.8;
    if (rz.length) this.rearZ = avg(rz);
    else this.rearZ = this.box.min.z + 0.8;
    if (xs.length) this.halfTrack = avg(xs);
    const smoke = [...tpl.frameMatrices].find(([n]) => /^smoke_motor$/i.test(n))?.[1];
    if (smoke) this.smokePoint.setFromMatrixPosition(smoke);
    else this.smokePoint.set((this.box.min.x + this.box.max.x) / 2, this.box.max.y * 0.6, this.box.max.z - 0.9);
  }

  private bodyMesh(mesh: THREE.Mesh, matrix: THREE.Matrix4, geometry: THREE.BufferGeometry, materials: THREE.Material[]): BodyMesh {
    const glass: GlassPiece[] = [];
    const pos = geometry.getAttribute("position");
    const index = geometry.index;
    const groups = geometry.groups.length ? geometry.groups : [{ start: 0, count: index ? index.count : pos.count, materialIndex: 0 }];
    groups.forEach((g, gi) => {
      const src = (materials[g.materialIndex ?? 0]?.userData.source ?? {}) as { diffuseTexture?: string };
      const tex = src.diffuseTexture ?? "";
      const lamp = /^2csvetla/i.test(tex);
      if (!lamp && !/^2ft19/i.test(tex)) return;
      const c = new THREE.Vector3();
      let n = 0;
      for (let i = g.start; i < g.start + g.count; i++) {
        const v = index ? index.getX(i) : i;
        c.x += pos.getX(v);
        c.y += pos.getY(v);
        c.z += pos.getZ(v);
        n++;
      }
      if (n) glass.push({ group: gi, centre: c.divideScalar(n).applyMatrix4(matrix), lamp, broken: false });
    });
    return { mesh, matrix: matrix.clone(), inv: matrix.clone().invert(), original: geometry, originalMaterial: mesh.material, dented: null, glass };
  }

  /** push vertices within `radius` of the model-space point `p` along `dir` (model space, unit) */
  dent(p: THREE.Vector3, dir: THREE.Vector3, amount: number, radius: number) {
    for (const b of this.bodies) {
      const lp = _dp.copy(p).applyMatrix4(b.inv);
      const ld = _dd.copy(dir).transformDirection(b.inv);
      if (!b.dented) {
        // cheap reject: bounding box of the part
        const bb = b.original.boundingBox ?? (b.original.computeBoundingBox(), b.original.boundingBox!);
        if (bb.distanceToPoint(lp) > radius) continue;
        b.dented = copyGeometry(b.original);
        b.mesh.geometry = b.dented;
      }
      const pos = b.dented.getAttribute("position") as THREE.BufferAttribute;
      const arr = pos.array as Float32Array;
      let changed = false;
      for (let i = 0; i < pos.count; i++) {
        const dx = arr[i * 3] - lp.x, dy = (arr[i * 3 + 1] - lp.y) * 0.6, dz = arr[i * 3 + 2] - lp.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 >= radius * radius) continue;
        const w = 1 - Math.sqrt(d2) / radius;
        const k = amount * w * w * (0.8 + Math.random() * 0.4); // a bit uneven = crumpled
        arr[i * 3] += ld.x * k;
        arr[i * 3 + 1] += ld.y * k - k * 0.15;
        arr[i * 3 + 2] += ld.z * k;
        changed = true;
      }
      if (changed) {
        pos.needsUpdate = true;
        b.dented.computeVertexNormals();
      }
    }
  }

  /** windows / lamps near the model-space point break; returns how many */
  breakGlass(p: THREE.Vector3, radius: number): number {
    let n = 0;
    for (const b of this.bodies)
      for (const g of b.glass) {
        if (g.broken || Math.hypot(g.centre.x - p.x, g.centre.z - p.z) > radius) continue;
        g.broken = true;
        n++;
        if (!Array.isArray(b.mesh.material)) b.mesh.material = BROKEN; // the whole part is this glass
        else {
          const mats = [...b.mesh.material];
          mats[b.mesh.geometry.groups[g.group]?.materialIndex ?? 0] = BROKEN;
          b.mesh.material = mats;
        }
      }
    return n;
  }

  repair() {
    for (const b of this.bodies) {
      if (b.dented) {
        b.mesh.geometry = b.original;
        b.dented.dispose();
        b.dented = null;
      }
      b.mesh.material = b.originalMaterial;
      for (const g of b.glass) g.broken = false;
    }
  }

  dispose() {
    this.group.removeFromParent();
    for (const b of this.bodies) b.dented?.dispose();
  }
}

/** grey / black smoke from the engine of a damaged car (sprites in mission space) */
class CarSmoke {
  readonly group = new THREE.Group();
  private readonly puffs: { s: THREE.Sprite; age: number; life: number; vel: THREE.Vector3 }[] = [];
  private acc = 0;
  private static texture: THREE.Texture | null = null;

  constructor() {
    this.group.name = "kouř";
    if (!CarSmoke.texture) {
      const c = document.createElement("canvas");
      c.width = c.height = 64;
      const x = c.getContext("2d")!;
      const g = x.createRadialGradient(32, 32, 2, 32, 32, 31);
      g.addColorStop(0, "rgba(255,255,255,0.9)");
      g.addColorStop(0.5, "rgba(255,255,255,0.35)");
      g.addColorStop(1, "rgba(255,255,255,0)");
      x.fillStyle = g;
      x.fillRect(0, 0, 64, 64);
      CarSmoke.texture = new THREE.CanvasTexture(c);
    }
  }

  /** damage 0–100; `at` = emitter in mission space */
  update(dt: number, damage: number, at: THREE.Vector3) {
    const rate = damage < 50 ? 0 : 6 + (damage - 50) * 0.5;
    this.acc += rate * dt;
    while (this.acc >= 1) {
      this.acc -= 1;
      let p = this.puffs.find((q) => q.age >= q.life);
      if (!p) {
        if (this.puffs.length >= 60) break;
        const mat = new THREE.SpriteMaterial({ map: CarSmoke.texture, depthWrite: false, transparent: true, fog: true });
        p = { s: new THREE.Sprite(mat), age: 0, life: 1, vel: new THREE.Vector3() };
        this.group.add(p.s);
        this.puffs.push(p);
      }
      p.age = 0;
      p.life = 1.6 + Math.random() * 1.2;
      p.s.position.copy(at).add(_sm.set(Math.random() - 0.5, 0, Math.random() - 0.5).multiplyScalar(0.3));
      p.vel.set((Math.random() - 0.5) * 0.6, 1.2 + Math.random() * 0.8, (Math.random() - 0.5) * 0.6);
      const dark = THREE.MathUtils.clamp((damage - 60) / 40, 0, 1);
      (p.s.material as THREE.SpriteMaterial).color.setScalar(0.75 - dark * 0.65);
      p.s.visible = true;
    }
    for (const p of this.puffs) {
      if (p.age >= p.life) {
        p.s.visible = false;
        continue;
      }
      p.age += dt;
      const t = p.age / p.life;
      p.s.position.addScaledVector(p.vel, dt);
      p.s.scale.setScalar(0.5 + t * 2.2);
      (p.s.material as THREE.SpriteMaterial).opacity = 0.55 * (1 - t);
    }
  }

  dispose() {
    this.group.removeFromParent();
    for (const p of this.puffs) p.s.material.dispose();
  }
}

export class Driver {
  /** ground contact centre, world space */
  readonly pos = new THREE.Vector3();
  /** heading: forward = (sin h, 0, cos h) in world space */
  heading = 0;
  /** m/s along the heading (negative = reverse) */
  speed = 0;
  private steer = 0;
  private vy = 0;
  private grounded = true;
  private pitch = 0;
  private roll = 0;
  private spin = 0;
  private readonly lastSafe = new THREE.Vector3();
  private lastSafeHeading = 0;
  private readonly near: number[] = [];
  readonly car: CarBody;
  private readonly smoke = new CarSmoke();
  spec: CarSpec = DEFAULT_SPEC;
  /** 1… forward gears, -1 reverse */
  gear = 1;
  /** 0–100 % of the rev range */
  rpm = 0;
  /** 0–1 throttle (smoothed) */
  load = 0;
  /** 0–1 tyre squeal */
  slip = 0;
  /** 0–100 % */
  damage = 0;
  private shiftT = 0;
  private sinceHit = 1;
  /** crash callback (impact speed m/s, world position, windows broken) */
  onCrash: ((impact: number, at: THREE.Vector3, glass: boolean) => void) | null = null;
  onGear: ((gear: number) => void) | null = null;
  /** extra round obstacles (world space XZ + radius) – the ambient traffic */
  obstacles: { x: number; z: number; r: number }[] = [];
  private camDist = 7;
  private readonly world: CollisionWorld;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: FlyControls;
  private readonly keys: ReadonlySet<string>;
  private readonly root: THREE.Object3D;

  constructor(world: CollisionWorld, tpl: ModelTemplate, missionRoot: THREE.Object3D, camera: THREE.PerspectiveCamera, controls: FlyControls) {
    this.world = world;
    this.camera = camera;
    this.controls = controls;
    this.keys = controls.keys;
    this.root = missionRoot;
    this.car = new CarBody(tpl);
    missionRoot.add(this.car.group);
    missionRoot.add(this.smoke.group);
  }

  get engineDead() {
    return this.damage >= 100;
  }
  /** horn key held (only while driving) */
  hornHeld = false;

  repair() {
    this.damage = 0;
    this.car.repair();
  }

  get length() {
    return this.car.box.max.z - this.car.box.min.z;
  }
  get kmh() {
    return Math.abs(this.speed) * 3.6;
  }
  forward(out = new THREE.Vector3()) {
    return out.set(Math.sin(this.heading), 0, Math.cos(this.heading));
  }
  right(out = new THREE.Vector3()) {
    return out.set(-Math.cos(this.heading), 0, Math.sin(this.heading));
  }

  /** put the car on the ground at (x, z) facing `heading`; false when there is no floor */
  place(x: number, y: number, z: number, heading: number): boolean {
    const g = this.world.groundAt(x, z, y + 2);
    if (g === null) return false;
    this.pos.set(x, g, z);
    this.heading = heading;
    this.speed = 0;
    this.vy = 0;
    this.pitch = this.roll = 0;
    this.lastSafe.copy(this.pos);
    this.lastSafeHeading = heading;
    this.pushOutOfWalls(); // spawned against a wall → slide out
    this.updateMatrix();
    return true;
  }

  /** world position for the driver to get out (left side of the car) */
  exitPoint(out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(this.pos).addScaledVector(this.right(), -(this.car.box.max.x - this.car.box.min.x) / 2 - 0.8);
  }

  update(dt: number, driving = true) {
    this.hornHeld = driving && this.input("KeyH") && !this.engineDead;
    if (driving && this.input("KeyO")) this.repair();
    let left = Math.min(dt, 0.25);
    while (left > 1e-4) {
      const step = Math.min(left, SUBSTEP);
      this.step(step, driving);
      left -= step;
    }
    this.updateMatrix();
    if (driving) this.updateCamera(dt);
    _c.copy(this.car.smokePoint).applyMatrix4(this.car.group.matrix);
    this.smoke.update(Math.min(dt, 0.1), this.damage, _c);
  }

  private input(code: string, alt?: string) {
    return this.keys.has(code) || (alt !== undefined && this.keys.has(alt));
  }

  private step(dt: number, driving: boolean) {
    const dead = this.engineDead;
    const throttle = driving && !dead && this.input("KeyW", "ArrowUp");
    const brake = driving && this.input("KeyS", "ArrowDown");
    const hand = driving && this.input("Space");
    const steerIn = driving ? (this.input("KeyD", "ArrowRight") ? 1 : 0) - (this.input("KeyA", "ArrowLeft") ? 1 : 0) : 0;
    if (driving && this.input("KeyR")) this.reset();

    // steering: less lock at speed
    const maxSteer = 0.6 / (1 + Math.abs(this.speed) / 14);
    const target = steerIn * maxSteer;
    this.steer += THREE.MathUtils.clamp(target - this.steer, -2.5 * dt, 2.5 * dt);

    this.sinceHit += dt;
    this.shiftT = Math.max(0, this.shiftT - dt);
    // damaged engine: less power from 50 %
    const health = 1 - 0.4 * THREE.MathUtils.smoothstep(this.damage, 50, 100);
    const maxSpeed = this.spec.maxSpeed * health;
    const accel = this.spec.accel * health * (this.shiftT > 0 ? 0.3 : 1);
    if (this.grounded) {
      let v = this.speed;
      if (throttle) v = v < -0.3 ? v + BRAKE * dt : v + accel * Math.max(0.12, 1 - v / maxSpeed) * dt;
      else if (brake) v = v > 0.3 ? v - BRAKE * dt : dead ? v : Math.max(-MAX_REVERSE, v - 4 * dt);
      else v -= Math.sign(v) * Math.min(Math.abs(v), (ROLL_DRAG + 0.0012 * v * v) * dt);
      if (hand) v -= Math.sign(v) * Math.min(Math.abs(v), 9 * dt);
      // uphill / downhill
      v -= Math.sin(this.pitch) * 9.81 * dt * (throttle || brake ? 0.5 : 1);
      if (!throttle && !brake && Math.abs(v) < 0.05) v = 0;
      this.speed = v;
      // bicycle model; the handbrake lets the rear slide a little
      const wheelbase = Math.max(1.5, this.car.frontZ - this.car.rearZ);
      const yawRate = (this.speed * Math.tan(this.steer)) / wheelbase;
      this.heading -= yawRate * dt * (hand && Math.abs(this.speed) > 5 ? 1.6 : 1);
    }
    this.engine(dt, throttle, brake && this.speed <= 0.3 && !dead, hand);

    // move in short pieces so the car cannot tunnel through thin walls
    const f = this.forward(_f);
    const dist = this.speed * dt;
    const pieces = Math.max(1, Math.ceil(Math.abs(dist) / 0.3));
    for (let i = 0; i < pieces; i++) {
      _before.copy(this.pos);
      this.pos.addScaledVector(f, dist / pieces);
      this.pushOutOfWalls();
      if (this.world.groundAt(this.pos.x, this.pos.z, this.pos.y + CLIMB + 0.5) === null) {
        this.pos.copy(_before); // edge of the world
        this.speed = 0;
        break;
      }
    }
    this.spin += (this.speed * dt) / this.car.wheelRadius;
    this.followGround(dt);
    if (this.pos.y < -500) this.reset();
  }

  /** height + pitch/roll from the four wheel contacts */
  private followGround(dt: number) {
    const f = this.forward(_f);
    const r = this.right(_r);
    const c = this.car;
    const probe = (side: number, z: number) => {
      const x = this.pos.x + r.x * side * c.halfTrack + f.x * z;
      const zz = this.pos.z + r.z * side * c.halfTrack + f.z * z;
      return this.world.groundAt(x, zz, this.pos.y + CLIMB);
    };
    const fl = probe(-1, c.frontZ), fr = probe(1, c.frontZ), rl = probe(-1, c.rearZ), rr = probe(1, c.rearZ);
    const hs = [fl, fr, rl, rr].filter((h): h is number => h !== null);
    const centre = this.world.groundAt(this.pos.x, this.pos.z, this.pos.y + CLIMB);
    if (centre !== null) hs.push(centre);
    if (!hs.length) {
      this.fall(dt, null);
      return;
    }
    const ground = hs.reduce((s, h) => s + h, 0) / hs.length;
    this.fall(dt, ground);
    if (this.grounded) {
      const val = (h: number | null) => h ?? ground;
      const front = (val(fl) + val(fr)) / 2, rear = (val(rl) + val(rr)) / 2;
      const leftSide = (val(fl) + val(rl)) / 2, rightSide = (val(fr) + val(rr)) / 2;
      const tp = Math.atan2(front - rear, c.frontZ - c.rearZ);
      const tr = Math.atan2(leftSide - rightSide, 2 * c.halfTrack);
      const k = Math.min(1, dt * 12);
      this.pitch += (THREE.MathUtils.clamp(tp, -0.6, 0.6) - this.pitch) * k;
      this.roll += (THREE.MathUtils.clamp(tr, -0.5, 0.5) - this.roll) * k;
      if (Math.abs(this.speed) < 0.5 && Math.abs(this.roll) < 0.3) {
        this.lastSafe.copy(this.pos);
        this.lastSafeHeading = this.heading;
      }
    }
  }

  private fall(dt: number, ground: number | null) {
    if (ground !== null && this.pos.y <= ground + 0.05 && this.vy <= 0) {
      this.pos.y = ground;
      this.vy = 0;
      this.grounded = true;
      return;
    }
    this.vy -= GRAVITY * dt;
    const next = this.pos.y + this.vy * dt;
    if (ground !== null && next <= ground) {
      if (this.vy < -8 && this.sinceHit > 0.3) {
        this.sinceHit = 0;
        this.damage = Math.min(100, this.damage + (-this.vy - 8) * 2);
        this.onCrash?.(-this.vy * 0.6, this.pos, false);
      }
      this.pos.y = ground;
      this.vy = 0;
      this.grounded = true;
    } else {
      this.pos.y = next;
      this.grounded = false;
    }
  }

  /** circles along the car (horizontal), against near-vertical triangles + lamp posts + traffic */
  private pushOutOfWalls() {
    const w = this.world;
    const c = this.car;
    const f = this.forward(_f);
    const r = this.right(_r);
    const hw = Math.min(1.05, (c.box.max.x - c.box.min.x) / 2) * 0.95;
    const z0 = c.box.min.z + hw * 0.8, z1 = c.box.max.z - hw * 0.8;
    const n = Math.max(2, Math.ceil((z1 - z0) / hw) + 1);
    const cx = (c.box.min.x + c.box.max.x) / 2;
    const normal = _n.set(0, 0, 0);
    let hit = false;
    for (let iter = 0; iter < 3; iter++) {
      let moved = false;
      w.query(this.pos.x + f.x * (z0 + z1) / 2, this.pos.z + f.z * (z0 + z1) / 2, (z1 - z0) / 2 + hw + 0.2, this.near);
      for (let k = 0; k < n; k++) {
        const z = z0 + ((z1 - z0) * k) / (n - 1);
        for (const h of [0.75, 1.25]) {
          _c.set(this.pos.x + f.x * z + r.x * cx, this.pos.y + h, this.pos.z + f.z * z + r.z * cx);
          for (const i of this.near) {
            if (Math.abs(w.normals[i * 3 + 1]) > 0.7) continue; // floors / roofs
            closestPointOnTriangle(w.tri, i * 9, _c, _q);
            if (Math.abs(_q.y - _c.y) > 0.5) continue; // kerbs below, balconies above
            const dx = _c.x - _q.x, dz = _c.z - _q.z;
            const d = Math.hypot(dx, dz);
            if (d >= hw || d < 1e-5) continue;
            const push = hw - d;
            this.pos.x += (dx / d) * push;
            this.pos.z += (dz / d) * push;
            _c.x += (dx / d) * push;
            _c.z += (dz / d) * push;
            normal.x += dx / d;
            normal.z += dz / d;
            moved = hit = true;
          }
          if (h > 1) continue;
          for (const ci of w.cylindersNear(_c.x, _c.z)) {
            const cy = w.cylinders[ci];
            if (this.pos.y + 1.6 < cy.y0 || this.pos.y > cy.y1) continue;
            if (this.pushCircle(_c, cy.x, cy.z, cy.r + hw, normal)) moved = hit = true;
          }
          for (const o of this.obstacles) if (this.pushCircle(_c, o.x, o.z, o.r + hw, normal)) moved = hit = true;
        }
      }
      if (!moved) break;
    }
    if (!hit || normal.lengthSq() < 1e-6) return;
    normal.normalize();
    // remove the velocity going into the wall, keep the sliding part
    const vx = f.x * this.speed, vz = f.z * this.speed;
    const vn = vx * normal.x + vz * normal.z;
    if (vn >= 0) return;
    if (-vn > 2.5) this.hit(-vn, normal);
    const nx = vx - normal.x * vn * 1.15, nz = vz - normal.z * vn * 1.15;
    this.speed = (nx * f.x + nz * f.z) * 0.92;
  }

  /** automatic gearbox + rev counter + tyre squeal (drives the engine sound) */
  private engine(dt: number, throttle: boolean, reversing: boolean, hand: boolean) {
    const v = Math.abs(this.speed);
    const n = this.spec.gears;
    const top = (g: number) => this.spec.maxSpeed * Math.pow(g / n, 0.75);
    let target: number;
    if (this.speed < -0.3) {
      this.gear = -1;
      target = v / MAX_REVERSE;
    } else {
      if (this.gear < 1) this.gear = 1;
      if (this.gear < n && v > top(this.gear) * 0.93 && throttle) {
        this.gear++;
        this.shiftT = 0.22;
        this.onGear?.(this.gear);
      } else if (this.gear > 1 && v < top(this.gear - 1) * 0.55) {
        this.gear--;
        if (throttle) this.onGear?.(this.gear);
      }
      target = v / top(this.gear);
    }
    const pressing = throttle || reversing;
    if (v < 1 && pressing) target = Math.max(target, 0.45); // launch / revving against a wall
    if (!pressing && v < 0.5) target = 0;
    if (this.shiftT > 0) target *= 0.7;
    const k = Math.min(1, dt * 8);
    this.rpm += (THREE.MathUtils.clamp(target, 0, 1.03) * 100 - this.rpm) * k;
    this.load += ((pressing ? 1 : 0) - this.load) * Math.min(1, dt * 6);
    let slip = 0;
    if (this.grounded) {
      if (hand && v > 4) slip = Math.min(1, v / 15);
      slip = Math.max(slip, THREE.MathUtils.clamp((Math.abs(this.steer) - 0.12) * 4, 0, 1) * THREE.MathUtils.clamp((v - 14) / 10, 0, 1));
    }
    this.slip += (slip - this.slip) * Math.min(1, dt * 10);
  }

  /** a crash: dent the body on the side facing the obstacle, break glass, add damage */
  private hit(impact: number, normal: THREE.Vector3) {
    if (this.sinceHit < 0.2) return;
    this.sinceHit = 0;
    const f = this.forward(_a);
    const r = this.right(_b);
    // side of the car that touched the obstacle, in model space (x = right, z = forward)
    const lx = -(normal.x * r.x + normal.z * r.z);
    const lz = -(normal.x * f.x + normal.z * f.z);
    const box = this.car.box;
    const cx = (box.min.x + box.max.x) / 2, cz = (box.min.z + box.max.z) / 2;
    const hx = (box.max.x - box.min.x) / 2, hz = (box.max.z - box.min.z) / 2;
    const t = Math.min(Math.abs(lx) > 1e-3 ? hx / Math.abs(lx) : Infinity, Math.abs(lz) > 1e-3 ? hz / Math.abs(lz) : Infinity);
    const p = _hp.set(cx + lx * t, box.min.y + (box.max.y - box.min.y) * 0.45, cz + lz * t);
    const dir = _hd.set(-lx, 0, -lz).normalize();
    const amount = Math.min(0.4, (impact - 2.5) * 0.035);
    const radius = 0.55 + Math.min(0.65, impact * 0.04);
    this.car.dent(p, dir, amount, radius);
    const glass = impact > 7 ? this.car.breakGlass(p, radius + 0.6) : 0;
    this.damage = Math.min(100, this.damage + (impact - 2.5) * 3.2);
    this.onCrash?.(impact, this.pos, glass > 0);
  }

  private pushCircle(c: THREE.Vector3, x: number, z: number, min: number, normal: THREE.Vector3): boolean {
    const dx = c.x - x, dz = c.z - z;
    const d = Math.hypot(dx, dz);
    if (d >= min || d < 1e-5) return false;
    const push = min - d;
    this.pos.x += (dx / d) * push;
    this.pos.z += (dz / d) * push;
    c.x += (dx / d) * push;
    c.z += (dz / d) * push;
    normal.x += dx / d;
    normal.z += dz / d;
    return true;
  }

  /** back on the wheels where the car last stood still */
  reset() {
    this.place(this.lastSafe.x, this.lastSafe.y + 0.5, this.lastSafe.z, this.lastSafeHeading);
  }

  /** mission-space (mirrored) matrix of the car + wheel rotation */
  private updateMatrix() {
    const f = this.forward(_f);
    const r = this.right(_r);
    // tilt: pitch around the right axis, then roll around the tilted forward axis
    const fw = _a.copy(f).multiplyScalar(Math.cos(this.pitch)).addScaledVector(_up, Math.sin(this.pitch));
    const up = _b.copy(_up).multiplyScalar(Math.cos(this.pitch)).addScaledVector(f, -Math.sin(this.pitch));
    up.multiplyScalar(Math.cos(this.roll)).addScaledVector(r, Math.sin(this.roll)).normalize();
    // world → mission space (z mirrored); right = up × forward keeps the basis right-handed there
    fw.z = -fw.z;
    up.z = -up.z;
    const right = _r2.crossVectors(up, fw).normalize();
    const g = this.car.group;
    g.matrix.makeBasis(right, up, fw).setPosition(this.pos.x, this.pos.y, -this.pos.z);
    g.matrixWorldNeedsUpdate = true;
    for (const w of this.car.wheels) {
      w.mesh.matrix.copy(w.base);
      if (w.front) w.mesh.matrix.multiply(_m.makeRotationY(this.steer));
      w.mesh.matrix.multiply(_m.makeRotationX(this.spin));
    }
  }

  /** chase camera; the mouse can look around, after a moment it swings back behind the car */
  private updateCamera(dt: number) {
    const f = this.forward(_f);
    const behindYaw = Math.atan2(-f.x, -f.z); // camera yaw that looks along the car
    const a = this.controls.angles;
    if (performance.now() - this.controls.lastRotate > 1500) {
      const back = this.speed < -1 ? behindYaw + Math.PI : behindYaw; // reversing → look back
      let d = back - a.yaw;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      const k = Math.min(1, dt * (Math.abs(this.speed) > 1 ? 3 : 1));
      this.controls.setAngles(a.yaw + d * k, a.pitch + (-0.18 - a.pitch) * Math.min(1, dt * 2));
    }
    this.camDist += (6 + this.length * 0.6 + Math.abs(this.speed) * 0.06 - this.camDist) * Math.min(1, dt * 2);
    const look = _a.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const target = _b.copy(this.pos).setY(this.pos.y + 1.6);
    this.camera.position.copy(target).addScaledVector(look, -this.camDist);
    this.camera.position.y += 0.8;
    // keep the camera above the ground (looking from below the street is confusing)
    const g = this.world.groundAt(this.camera.position.x, this.camera.position.z, this.camera.position.y + 3);
    if (g !== null && this.camera.position.y < g + 0.6) this.camera.position.y = g + 0.6;
  }

  dispose() {
    this.car.dispose();
    this.smoke.dispose();
  }

  get missionRoot() {
    return this.root;
  }
}

const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
const _r2 = new THREE.Vector3();
const _n = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _q = new THREE.Vector3();
const _before = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _dp = new THREE.Vector3();
const _dd = new THREE.Vector3();
const _hp = new THREE.Vector3();
const _hd = new THREE.Vector3();
const _sm = new THREE.Vector3();
