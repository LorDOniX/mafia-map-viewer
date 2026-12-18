// First-person walking on the collision world: gravity, WASD, Shift = run, Space = jump.
// Mouse look is still done by FlyControls (drag or pointer lock); this only moves the camera.
import * as THREE from "three";
import { CollisionWorld, closestPointOnTriangle } from "../world/collision.ts";

const EYE = 1.7;
const RADIUS = 0.35;
const STEP = 0.55; // max step up (kerbs, stairs)
const GRAVITY = 22;
const JUMP = 6;
const WALK = 4.5;
const RUN = 9;
/** sphere centres above the feet used against walls */
const BODY = [0.75, 1.25, 1.65];

export class Walker {
  /** feet position */
  readonly pos = new THREE.Vector3();
  private vy = 0;
  private grounded = false;
  private lastSafe = new THREE.Vector3();
  private readonly world: CollisionWorld;
  private readonly camera: THREE.Camera;
  private readonly keys: ReadonlySet<string>;
  private near: number[] = [];
  /** called on every footstep (and landing) with the feet position and the surface material (materials.def) */
  onStep: ((pos: THREE.Vector3, material: number) => void) | null = null;
  private stride = 0;

  constructor(world: CollisionWorld, camera: THREE.Camera, keys: ReadonlySet<string>) {
    this.world = world;
    this.camera = camera;
    this.keys = keys;
    // drop from where the camera is
    this.pos.copy(camera.position).y -= EYE;
    this.lastSafe.copy(this.pos);
  }

  /** is there any floor below the camera at all? */
  hasGroundBelow(): boolean {
    return this.world.groundAt(this.pos.x, this.pos.z, this.pos.y + STEP) !== null;
  }

  update(dt: number) {
    // fixed sub-steps keep the physics stable at low frame rates
    let left = Math.min(dt, 0.25);
    while (left > 1e-4) {
      const step = Math.min(left, 1 / 30);
      this.step(step);
      left -= step;
    }
    this.camera.position.set(this.pos.x, this.pos.y + EYE, this.pos.z);
  }

  private step(dt: number) {
    const k = this.keys;
    // horizontal input relative to the view direction
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion).setY(0);
    if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1);
    fwd.normalize();
    const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
    const move = new THREE.Vector3()
      .addScaledVector(fwd, (k.has("KeyW") ? 1 : 0) - (k.has("KeyS") ? 1 : 0))
      .addScaledVector(right, (k.has("KeyD") ? 1 : 0) - (k.has("KeyA") ? 1 : 0));
    if (move.lengthSq() > 0) move.normalize().multiplyScalar((k.has("ShiftLeft") || k.has("ShiftRight") ? RUN : WALK) * dt);
    const running = k.has("ShiftLeft") || k.has("ShiftRight");
    const startX = this.pos.x, startZ = this.pos.z;

    if (k.has("Space") && this.grounded) {
      this.vy = JUMP;
      this.grounded = false;
    }

    // move in small sub-steps so fast running cannot tunnel through thin walls
    const steps = Math.max(1, Math.ceil(move.length() / (RADIUS * 0.5)));
    move.divideScalar(steps);
    for (let i = 0; i < steps; i++) {
      const before = this.pos.clone();
      this.pos.add(move);
      this.pushOutOfWalls();
      // never walk off into the void: there must be some floor below
      const g = this.world.groundAt(this.pos.x, this.pos.z, this.pos.y + STEP);
      if (g === null) this.pos.copy(before);
      else if (this.grounded && g > this.pos.y - STEP && g <= this.pos.y + STEP) this.pos.y = g; // follow slopes/steps
    }

    // gravity
    this.vy -= GRAVITY * dt;
    const ground = this.world.groundAt(this.pos.x, this.pos.z, this.pos.y + (this.grounded ? STEP : 0.05));
    const nextY = this.pos.y + this.vy * dt;
    if (ground !== null && nextY <= ground) {
      const landed = !this.grounded && this.vy < -4;
      this.pos.y = ground;
      this.vy = 0;
      this.grounded = true;
      this.lastSafe.copy(this.pos);
      if (landed) this.footstep();
      // a step every stride of real movement (walls stop the counting too)
      this.stride += Math.hypot(this.pos.x - startX, this.pos.z - startZ);
      if (this.stride >= (running ? 2.6 : 1.8)) {
        this.stride = 0;
        this.footstep();
      }
    } else {
      this.pos.y = nextY;
      this.grounded = false;
    }
    if (this.pos.y < -500) {
      // fell through somewhere → back to the last place we stood
      this.pos.copy(this.lastSafe);
      this.vy = 0;
    }
  }

  private footstep() {
    if (!this.onStep) return;
    this.onStep(this.pos, this.world.materialAt(this.pos.x, this.pos.z, this.pos.y + 0.1));
  }

  private pushOutOfWalls() {
    const w = this.world;
    const c = new THREE.Vector3();
    const q = new THREE.Vector3();
    for (let iter = 0; iter < 3; iter++) {
      let moved = false;
      w.query(this.pos.x, this.pos.z, RADIUS + 0.1, this.near);
      for (const h of BODY) {
        c.set(this.pos.x, this.pos.y + h, this.pos.z);
        for (const i of this.near) {
          if (Math.abs(w.normals[i * 3 + 1]) > 0.7) continue; // floors/ceilings are handled by gravity
          closestPointOnTriangle(w.tri, i * 9, c, q);
          const dx = c.x - q.x, dz = c.z - q.z;
          const dy = c.y - q.y;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 >= RADIUS * RADIUS) continue;
          const hd = Math.hypot(dx, dz);
          if (hd < 1e-5) continue;
          const push = RADIUS - Math.sqrt(d2);
          this.pos.x += (dx / hd) * push;
          this.pos.z += (dz / hd) * push;
          c.x = this.pos.x;
          c.z = this.pos.z;
          moved = true;
        }
      }
      for (const ci of w.cylindersNear(this.pos.x, this.pos.z)) {
        const cy = w.cylinders[ci];
        if (this.pos.y + 1.8 < cy.y0 || this.pos.y > cy.y1) continue;
        const dx = this.pos.x - cy.x, dz = this.pos.z - cy.z;
        const d = Math.hypot(dx, dz);
        const min = cy.r + RADIUS;
        if (d >= min || d < 1e-5) continue;
        this.pos.x = cy.x + (dx / d) * min;
        this.pos.z = cy.z + (dz / d) * min;
        moved = true;
      }
      if (!moved) break;
    }
  }
}
