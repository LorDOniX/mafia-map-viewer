import * as THREE from "three";
import { fetchGameFile, loadTexture, type ModelTemplate } from "./assets.ts";
import { Character, loadClip, type CharacterClip } from "./characters.ts";
import type { CollisionWorld } from "./collision.ts";
import type { MissionParticles } from "./particles.ts";
import type { MissionSounds } from "./sounds.ts";
import { parseMaterialsDef, parseSoundsDat, pickSoundFile, type GameSound, type SurfaceMaterial } from "../formats/soundTables.ts";

/**
 * Shooting while walking: the weapon's shot sound from tables/sounds.dat, its muzzle flash (effects.tbl), and the hit
 * by the surface of tree.klz – materials.def gives the hit sound, the bullet hole (maps/2dir*.bmp) and the hit effect
 * (hit_stonewall, hit_grass, hit_water…). People fall with the game's death animations, cars get hit_metal.
 * Rate of fire, spread and pellets are not in the data (they live in the game's exe) – set by hand here.
 */

export interface Weapon {
  /** sounds.dat ids of the shot / reload; the name shown is the sound's name ("Colt 1911") */
  shot: number;
  reload: number;
  /** effects.txt lines of the muzzle flash by day / night */
  muzzle: [number, number];
  /** seconds between shots, automatic fire while held */
  interval: number;
  auto: boolean;
  pellets: number;
  /** radians */
  spread: number;
  /** weapon icon of the game's HUD */
  icon: string;
}

export const WEAPONS: Weapon[] = [
  { shot: 70, reload: 155, muzzle: [14, 15], interval: 0.25, auto: false, pellets: 1, spread: 0.006, icon: "2w1911c.bmp" },
  { shot: 71, reload: 156, muzzle: [12, 13], interval: 0.085, auto: true, pellets: 1, spread: 0.022, icon: "2wthomc.bmp" },
  { shot: 72, reload: 215, muzzle: [16, 17], interval: 0.9, auto: false, pellets: 9, spread: 0.045, icon: "2wshotc.bmp" },
  { shot: 68, reload: 152, muzzle: [14, 15], interval: 0.55, auto: false, pellets: 1, spread: 0.003, icon: "2wsw27.bmp" },
];

const HOLES: Record<number, string> = { 2: "2dirbet", 3: "2dirdre", 4: "2dirple", 5: "2dirsklo" };
const BLOOD = 0;
const HIT_METAL = 3;
/** materials.def rows used for people and cars */
const MAT_BODY = 35;
const MAT_SHEET = 20;
const RANGE = 200;
const MAX_HOLES = 200;

export interface ShootingEnv {
  world: () => CollisionWorld | null;
  particles: () => MissionParticles | null;
  sounds: () => MissionSounds | null;
  /** the mission root (mirrored: mission space = its local space) */
  root: () => THREE.Object3D | null;
  cars: () => readonly { tpl: ModelTemplate; matrix: THREE.Matrix4 }[];
  night: () => boolean;
}

let tables: Promise<{ sounds: Map<number, GameSound>; materials: SurfaceMaterial[] }> | null = null;
function soundTables() {
  tables ??= Promise.all([fetchGameFile("tables/sounds.dat"), fetchGameFile("tables/materials.def")]).then(([s, m]) => ({
    sounds: s ? parseSoundsDat(s) : new Map<number, GameSound>(),
    materials: m ? parseMaterialsDef(m) : [],
  }));
  return tables;
}

/** death animations of the game: standing, by where the bullet hit */
const DEATH = {
  headFront: ["smrt stoj hlava zepredu"],
  headBack: ["smrt stoj hlava zezadu", "smrt stoj hlava zezadu02"],
  bodyFront: ["smrt stoj bricho a", "smrt stoj bricho b", "smrt stoj bricho c"],
  bodyBack: ["smrt stoj zada a", "smrt stoj zada b", "smrt stoj zada c"],
};
const clipCache = new Map<string, Promise<CharacterClip | null>>();
function clip(name: string) {
  let p = clipCache.get(name);
  if (!p) clipCache.set(name, (p = loadClip(name)));
  return p;
}

const boxes = new Map<string, THREE.Box3>();
/** the car's bounding box in its model space (from the parts' first LODs) */
function carBox(tpl: ModelTemplate): THREE.Box3 {
  let b = boxes.get(tpl.name);
  if (!b) {
    b = new THREE.Box3();
    const pb = new THREE.Box3();
    for (const p of tpl.parts) {
      const g = p.lods[0]?.geometry;
      if (!g) continue;
      g.computeBoundingBox();
      if (g.boundingBox) b.union(pb.copy(g.boundingBox).applyMatrix4(p.matrix));
    }
    if (b.isEmpty()) b.set(new THREE.Vector3(-0.9, 0, -2.3), new THREE.Vector3(0.9, 1.7, 2.3));
    boxes.set(tpl.name, b);
  }
  return b;
}

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _ray = new THREE.Ray();

/** basis with +z = `z` at `p`, all in mission space */
function frameAt(p: THREE.Vector3, z: THREE.Vector3): THREE.Matrix4 {
  const zz = z.clone().normalize();
  const x = new THREE.Vector3(0, 1, 0).cross(zz);
  if (x.lengthSq() < 1e-6) x.set(1, 0, 0);
  x.normalize();
  const y = zz.clone().cross(x).normalize();
  return new THREE.Matrix4().makeBasis(x, y, zz).setPosition(p);
}

export class Shooting {
  /** -1 = holstered */
  weapon = -1;
  readonly holes = new THREE.Group();
  private readonly env: ShootingEnv;
  private readonly camera: THREE.Camera;
  private held = false;
  private cooldown = 0;
  private holeMats = new Map<number, Promise<THREE.MeshBasicMaterial | null>>();
  private readonly holeGeo = new THREE.PlaneGeometry(1, 1);
  shots = 0;
  kills = 0;
  /** what the last bullet hit (status / tests) */
  lastHit = "";

  constructor(camera: THREE.Camera, env: ShootingEnv) {
    this.camera = camera;
    this.env = env;
    this.holes.name = "bullet holes";
  }

  /** shown name of a weapon (its sound's name in sounds.dat) */
  async weaponName(i: number): Promise<string> {
    const { sounds } = await soundTables();
    return sounds.get(WEAPONS[i]?.shot)?.name ?? `zbraň ${i + 1}`;
  }

  select(i: number) {
    this.weapon = i >= 0 && i < WEAPONS.length ? i : -1;
    this.cooldown = 0.3;
    if (this.weapon >= 0) void this.playSound(WEAPONS[this.weapon].reload, this.camera.position, 1);
  }

  trigger(down: boolean) {
    this.held = down && this.weapon >= 0;
    if (this.held && this.cooldown <= 0) this.fire();
  }

  update(dt: number) {
    this.cooldown -= dt;
    const w = WEAPONS[this.weapon];
    if (this.held && w?.auto && this.cooldown <= 0) this.fire();
    if (this.held && !w?.auto) this.held = false;
  }

  /** world → mission space */
  private toMission(v: THREE.Vector3): THREE.Vector3 {
    const root = this.env.root();
    return root ? root.worldToLocal(v.clone()) : v.clone();
  }

  private missionDir(d: THREE.Vector3): THREE.Vector3 {
    const root = this.env.root();
    if (!root) return d.clone();
    return d.clone().transformDirection(_m.copy(root.matrixWorld).invert());
  }

  private async playSound(id: number, at: THREE.Vector3, gain: number) {
    const { sounds } = await soundTables();
    const s = sounds.get(id);
    const file = s && pickSoundFile(s);
    if (s && file) void this.env.sounds()?.playOneShot(file, at.clone(), Math.max(s.far, 30), s.volume * gain);
  }

  fire() {
    const w = WEAPONS[this.weapon];
    if (!w) return;
    this.cooldown = w.interval;
    this.shots++;
    const cam = this.camera;
    const origin = cam.getWorldPosition(new THREE.Vector3());
    const fwd = cam.getWorldDirection(new THREE.Vector3());
    const right = new THREE.Vector3().crossVectors(fwd, cam.up).normalize();
    const up = new THREE.Vector3().crossVectors(right, fwd).normalize();
    void this.playSound(w.shot, origin, 1);
    // muzzle flash in front of the eyes, a bit right and down (where the gun would be)
    const muzzle = origin.clone().addScaledVector(fwd, 0.8).addScaledVector(right, 0.18).addScaledVector(up, -0.16);
    void this.env.particles()?.burst(w.muzzle[this.env.night() ? 1 : 0], frameAt(this.toMission(muzzle), this.missionDir(fwd)));
    for (let p = 0; p < w.pellets; p++) {
      const dir = fwd.clone().addScaledVector(right, (Math.random() * 2 - 1) * w.spread).addScaledVector(up, (Math.random() * 2 - 1) * w.spread).normalize();
      void this.shoot(origin, dir);
    }
  }

  private async shoot(origin: THREE.Vector3, dir: THREE.Vector3) {
    const { materials } = await soundTables();
    let best = RANGE;
    let hit: { kind: "world"; tri: number } | { kind: "person"; ch: Character } | { kind: "car" } | null = null;

    const world = this.env.world();
    const wh = world?.raycast(origin, dir, RANGE);
    if (world && wh) {
      best = wh.dist;
      hit = { kind: "world", tri: wh.tri };
    }
    // people: a capsule 0.3 m around the body, 0.1 … 1.85 m above the feet
    for (const ch of Character.all) {
      const r = ch.root;
      if (!r.parent || !r.visible) continue;
      r.getWorldPosition(_a);
      _b.copy(_a).y += 1.85;
      _a.y += 0.1;
      _ray.set(origin, dir);
      const seg = new THREE.Vector3();
      const ray = new THREE.Vector3();
      const d2 = _ray.distanceSqToSegment(_a, _b, ray, seg);
      const t = ray.distanceTo(origin);
      if (d2 < 0.3 * 0.3 && t < best && ray.sub(origin).dot(dir) > 0) {
        best = t;
        hit = { kind: "person", ch };
      }
    }
    // cars: their bounding boxes
    const root = this.env.root();
    if (root) {
      for (const c of this.env.cars()) {
        const wm = new THREE.Matrix4().multiplyMatrices(root.matrixWorld, c.matrix);
        _m.copy(wm).invert();
        _ray.set(_o.copy(origin).applyMatrix4(_m), _d.copy(dir).transformDirection(_m));
        const p = _ray.intersectBox(carBox(c.tpl), _a);
        if (!p) continue;
        const t = p.applyMatrix4(wm).distanceTo(origin);
        if (t < best) {
          best = t;
          hit = { kind: "car" };
        }
      }
    }
    if (!hit) return void (this.lastHit = "nic");
    this.lastHit = `${hit.kind} ${best.toFixed(1)} m`;
    const point = origin.clone().addScaledVector(dir, best);
    const back = dir.clone().negate();

    if (hit.kind === "world" && world) {
      const mat = materials[world.materials[hit.tri]] ?? materials[1];
      const n = new THREE.Vector3().fromArray(world.normals, hit.tri * 3);
      if (n.dot(dir) > 0) n.negate();
      if (mat?.hit.effect >= 0) void this.env.particles()?.burst(mat.hit.effect, frameAt(this.toMission(point), this.missionDir(n)));
      if (mat?.hit.sound >= 0) void this.playSound(mat.hit.sound, point, 1);
      if (mat && HOLES[mat.hit.hole]) void this.hole(mat.hit.hole, point, n);
    } else if (hit.kind === "person") {
      void this.env.particles()?.burst(BLOOD, frameAt(this.toMission(point), this.missionDir(back)));
      const s = materials[MAT_BODY]?.hit.sound;
      if (s !== undefined && s >= 0) void this.playSound(s, point, 1);
      void this.killPerson(hit.ch, point, dir);
    } else {
      void this.env.particles()?.burst(HIT_METAL, frameAt(this.toMission(point), this.missionDir(back)));
      const s = materials[MAT_SHEET]?.hit.sound;
      if (s !== undefined && s >= 0) void this.playSound(s, point, 1);
    }
  }

  private async killPerson(ch: Character, point: THREE.Vector3, dir: THREE.Vector3) {
    if (ch.dead) return;
    const feet = ch.root.getWorldPosition(new THREE.Vector3());
    // the character's facing in world space (its local +z)
    const facing = new THREE.Vector3(0, 0, 1).transformDirection(ch.root.matrixWorld);
    const fromBehind = facing.dot(dir) > 0;
    const head = point.y - feet.y > 1.45;
    const list = head ? (fromBehind ? DEATH.headBack : DEATH.headFront) : fromBehind ? DEATH.bodyBack : DEATH.bodyFront;
    const c = await clip(list[Math.floor(Math.random() * list.length)]);
    ch.kill(c);
    this.kills++;
  }

  private async hole(kind: number, point: THREE.Vector3, normal: THREE.Vector3) {
    let p = this.holeMats.get(kind);
    if (!p) {
      const name = HOLES[kind];
      p = Promise.all([loadTexture(`${name}.bmp`, false, false), loadTexture(`${name}+.bmp`, false, false)]).then(([map, alpha]) => {
        if (!map) return null;
        if (alpha) alpha.colorSpace = THREE.NoColorSpace;
        return new THREE.MeshBasicMaterial({ map, alphaMap: alpha, transparent: true, depthWrite: false, side: THREE.DoubleSide, color: 0xb0b0b0 });
      });
      this.holeMats.set(kind, p);
    }
    const mat = await p;
    if (!mat) return;
    const m = new THREE.Mesh(this.holeGeo, mat);
    m.scale.setScalar(kind === 5 ? 0.22 : 0.12);
    m.position.copy(point).addScaledVector(normal, 0.012);
    m.lookAt(_a.copy(m.position).add(normal));
    m.rotateZ(Math.random() * Math.PI * 2);
    m.renderOrder = 2;
    this.holes.add(m);
    while (this.holes.children.length > MAX_HOLES) this.holes.children[0].removeFromParent();
  }

  dispose() {
    this.holes.clear();
    this.holes.removeFromParent();
  }
}
