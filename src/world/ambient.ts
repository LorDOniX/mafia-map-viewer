// Ambient life: pedestrians and traffic the game would spawn at runtime.
// Model lists come from the mission's own setup objects in scene2.bin (special type 18 = pedestrians,
// 12 = traffic). Pedestrians walk the check.bin walkway graph (type 1), cars drive the road.bin road
// network (crossroads + waypoint chains, see lanes.ts). The check.bin type 4/8 "lanes" are tram rails
// (transit.ts). About two thirds of the pedestrians walk; of the rest about half stand in small talking
// groups, some smoke, the others idle; benches near the centre get people sitting on them (behaviours.ts).
// The player's car scares them: they jump aside, or get knocked down, then run off (reactions.ts).
import * as THREE from "three";
import { fetchGameFile, loadModel, type ModelTemplate } from "./assets.ts";
import { Character, loadClip, measureGait, type CharacterClip } from "./characters.ts";
import { Performer, benchSitter, loadBehaviourClips, talkingGroup } from "./behaviours.ts";
import { Reaction, dodgeReaction, hitReaction, loadReactionClips, type ReactionClips } from "./reactions.ts";
import { parseCheckBin, parseRoadBin, type CheckPoint } from "../formats/navigation.ts";
import { roadNet, type LaneNet } from "./lanes.ts";
import { Light, type TrafficSignals } from "./signals.ts";
import type { LoadedMission } from "./mission.ts";

export interface AmbientDefs {
  pedestrians: string[]; // model paths
  cars: { name: string; model: string; density: number }[];
}

const latin1 = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join("");

export function parseAmbientDefs(mission: LoadedMission): AmbientDefs {
  const pedestrians = new Set<string>();
  const cars = new Map<string, { name: string; model: string; density: number }>();
  for (const o of mission.scene2.objects) {
    const d = o.specialData;
    if (!d) continue;
    if (o.specialType === 18) {
      // header + fixed 17-byte name slots; names are "xxx.i3d" (the .4ds model of the same name)
      for (const m of latin1(d).matchAll(/([A-Za-z][\w-]*)\.i3d/gi)) pedestrians.add(`models/${m[1].toLowerCase()}.4ds`);
    } else if (o.specialType === 12 && d.length >= 24) {
      const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
      const n = dv.getUint32(20, true);
      for (let i = 0; i < n; i++) {
        const off = 24 + i * 32;
        if (off + 32 > d.length) break;
        const name = latin1(d.subarray(off, off + 20)).replace(/\0.*$/s, "");
        const density = dv.getFloat32(off + 20, true);
        if (!name || !/^[\w-]+$/.test(name)) continue;
        // car table names map to "<name>00.4ds" (00 = first colour variant)
        cars.set(name.toLowerCase(), { name, model: `models/${name.toLowerCase()}00.4ds`, density: Math.max(density, 0.1) });
      }
    }
  }
  return { pedestrians: [...pedestrians], cars: [...cars.values()] };
}

const IDLE_ANIMS = ["stuj", "nuda01", "nuda02", "nuda03"];
/** benches people sit on: seat x offsets along the bench, seat point (model space) and facing */
const BENCHES = [
  { model: /@lav01\.4ds$/, seats: [-0.45, 0.45], y: 0, z: -0.15, yaw: 0 },
  { model: /xlavicka\.4ds$/, seats: [-0.45, 0.45], y: 0, z: -0.15, yaw: 0 },
];
const WALK_ANIMS = { male: "walk1", female: "walk woman1" };

interface Car {
  tpl: ModelTemplate;
  /** lane nodes (LaneNet indices): driving from → to, then on to `next` */
  from: number;
  to: number;
  next: number;
  rand: () => number;
  dist: number;
  speed: number;
  maxSpeed: number;
  yaw: number;
  wheelAngle: number;
  /** mission-local placement */
  matrix: THREE.Matrix4;
  dir: THREE.Vector3;
}

interface CarModel {
  cars: Car[];
  parts: { mesh: THREE.InstancedMesh; matrix: THREE.Matrix4; wheelRadius: number }[];
}

/** random continuation of a lane node, -1 if none */
function pickNext(net: LaneNet, i: number, rand: () => number): number {
  const n = net.next[i];
  return n.length ? n[Math.floor(rand() * n.length)] : -1;
}

interface Walker {
  ch: Character;
  from: number;
  to: number;
  /** metres travelled on the current segment */
  dist: number;
  speed: number;
  yawOffset: number;
  side: number;
  yaw: number;
  rand: () => number;
}

/** small deterministic RNG so a respawn at the same spot looks the same */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

export class AmbientLife {
  readonly group = new THREE.Group();
  defs: AmbientDefs;
  private points: CheckPoint[] | null = null;
  private roads: LaneNet | null = null;
  /** raised drawbridges (mission space) – cars wait in front of them */
  blockers: THREE.Vector3[] = [];
  /** mission-space positions that traffic keeps its distance from like from another car (the player's car) */
  obstacles: THREE.Vector3[] = [];
  /** traffic lights – cars wait at red (set by main) */
  signals: TrafficSignals | null = null;
  private loaded = false;
  private mission: LoadedMission;
  private walkers: Walker[] = [];
  private cars: Car[] = [];
  private carModels: CarModel[] = [];
  private idlers: Character[] = [];
  private performers: Performer[] = [];
  /** share of the benches near the centre that get people */
  benchShare = 0.55;
  /** the player's car in mission space (set by main every frame) – people get out of its way */
  playerCar: { pos: THREE.Vector3; dir: THREE.Vector3; speed: number; half: number } | null = null;
  private reactions: Reaction[] = [];
  /** people who decided not to jump (they get hit or the car stops) */
  private frozen = new WeakSet<Character>();
  private reactionClips: ReactionClips | null = null;
  /** people knocked down since the last call of takeHits() */
  private hits = 0;
  /** people knocked down / jumped aside since the spawn */
  knocked = 0;
  dodged = 0;

  constructor(mission: LoadedMission) {
    this.mission = mission;
    this.group.name = "ambient";
    this.defs = parseAmbientDefs(mission);
    mission.root.add(this.group);
  }

  private async loadPoints() {
    if (this.loaded) return this.points;
    this.loaded = true;
    const [buf, road] = await Promise.all([fetchGameFile(`missions/${this.mission.name}/check.bin`), fetchGameFile(`missions/${this.mission.name}/road.bin`)]);
    this.points = buf ? parseCheckBin(buf) : null;
    try {
      this.roads = road ? roadNet(parseRoadBin(road)) : null;
    } catch (e) {
      console.warn("road.bin", e);
    }
    return this.points;
  }

  clear() {
    for (const w of this.walkers) w.ch.dispose();
    for (const c of this.idlers) c.dispose();
    for (const p of this.performers) p.ch.dispose();
    for (const r of this.reactions) r.ch.dispose();
    this.reactions = [];
    this.knocked = this.dodged = 0;
    this.walkers = [];
    this.idlers = [];
    this.performers = [];
    this.cars = [];
    this.carModels = [];
    for (const c of [...this.group.children]) {
      c.removeFromParent();
      (c as THREE.InstancedMesh).dispose?.();
    }
  }

  dispose() {
    this.clear();
    this.group.removeFromParent();
  }

  /** spawn around a point given in mission-local coordinates; returns a status line */
  async spawn(centerLocal: THREE.Vector3, radius: number, pedCount: number, carCount: number): Promise<string> {
    this.clear();
    const pts = (await this.loadPoints()) ?? [];
    const roads = this.roads;
    if (!pts.length && !roads) return "mise nemá check.bin ani road.bin, není kam postavy a auta rozmístit";
    // load the templates first so only models that really exist get placed
    const load = async <T extends { model: string }>(list: T[]) =>
      (await Promise.all(list.map(async (x) => ({ ...x, tpl: await loadModel(x.model) })))).filter((x) => x.tpl) as (T & { tpl: ModelTemplate })[];
    const pedestrians = await load(this.defs.pedestrians.map((model) => ({ model })));
    const cars = await load(this.defs.cars);
    if (!pedestrians.length && !cars.length) return "mise nemá nastavené chodce ani provoz (nebo chybí jejich modely)";

    const r2 = radius * radius;
    const near = (type: number) =>
      pts
        .map((p, i) => i)
        .filter((i) => {
          const p = pts[i];
          if ((p.type & 0xff) !== type) return false;
          const dx = p.position[0] - centerLocal.x;
          const dz = p.position[2] - centerLocal.z;
          return dx * dx + dz * dz < r2 && Math.abs(p.position[1] - centerLocal.y) < 250;
        });
    const rand = rng(Math.floor(centerLocal.x) * 73856093 ^ Math.floor(centerLocal.z) * 19349663);

    // direction along the first link to a point of the same kind
    const heading = (i: number, type: number) => {
      const p = pts[i];
      const l = p.links.find((k) => (pts[k.target]?.type & 0xff) === type && (type !== 4 || k.type === 4)) ?? p.links[0];
      const t = l ? pts[l.target] : null;
      if (!t) return rand() * Math.PI * 2;
      return Math.atan2(t.position[0] - p.position[0], t.position[2] - p.position[2]);
    };

    const placed: [number, number][] = [];
    const free = (x: number, z: number, minDist: number) => placed.every(([px, pz]) => (px - x) ** 2 + (pz - z) ** 2 > minDist * minDist);
    const pick = <T,>(list: T[]) => list[Math.floor(rand() * list.length)];
    const pickWeighted = () => {
      const total = cars.reduce((s, c) => s + c.density, 0);
      let x = rand() * total;
      for (const c of cars) if ((x -= c.density) <= 0) return c;
      return cars[cars.length - 1];
    };

    const byModel = new Map<ModelTemplate, THREE.Matrix4[]>();
    const put = (model: ModelTemplate, pos: number[], yaw: number, jitter: number) => {
      const m = new THREE.Matrix4().makeRotationY(yaw);
      m.setPosition(pos[0] + (rand() - 0.5) * jitter, pos[1], pos[2] + (rand() - 0.5) * jitter);
      let list = byModel.get(model);
      if (!list) byModel.set(model, (list = []));
      list.push(m);
    };

    const idleClips = (await Promise.all(IDLE_ANIMS.map(loadClip))).filter((c): c is CharacterClip => !!c);
    const walkClips = new Map<string, CharacterClip | null>();
    for (const n of new Set(Object.values(WALK_ANIMS))) walkClips.set(n, await loadClip(n));
    const gaits = new Map<string, { clip: CharacterClip; speed: number; forward: number } | null>();
    const gaitOf = (tpl: ModelTemplate) => {
      if (gaits.has(tpl.name)) return gaits.get(tpl.name)!;
      const female = /zena|woman|girl/.test(tpl.name);
      const clip = walkClips.get(female ? WALK_ANIMS.female : WALK_ANIMS.male) ?? walkClips.get(WALK_ANIMS.male) ?? null;
      const g = clip ? measureGait(tpl, clip.anim) : null;
      const res = clip && g ? { clip, ...g } : null;
      gaits.set(tpl.name, res);
      return res;
    };
    let walking = 0;
    let peds = 0;
    let talking = 0;
    let sitting = 0;
    const [beh, reactionClips] = await Promise.all([loadBehaviourClips(), loadReactionClips()]);
    this.reactionClips = reactionClips;
    const humans = pedestrians.filter((x) => x.tpl.skin?.human).map((x) => x.tpl);
    if (pedestrians.length) {
      const cand = near(1).sort(() => rand() - 0.5);
      for (const i of cand) {
        if (peds >= pedCount) break;
        const p = pts[i].position;
        if (!free(p[0], p[2], 2)) continue;
        placed.push([p[0], p[2]]);
        peds++;
        const tpl = pick(pedestrians).tpl;
        if (!tpl.skin?.human) {
          put(tpl, p, heading(i, 1) + (rand() < 0.5 ? Math.PI : 0), 1.2);
          continue;
        }
        const ch = new Character(tpl);
        this.group.add(ch.root);
        const gait = gaitOf(tpl);
        const next = this.walkTargets(i, -1);
        if (gait && next.length && rand() < 0.65) {
          const to = pick(next);
          const w: Walker = { ch, from: i, to, dist: rand() * 0.5, speed: gait.speed * (0.9 + rand() * 0.2), yawOffset: gait.forward > 0 ? 0 : Math.PI, side: (rand() - 0.5) * 1.2, yaw: NaN, rand };
          ch.play(gait.clip, rand(), w.speed / gait.speed);
          this.walkers.push(w);
          this.placeWalker(w, 0);
          walking++;
        } else if (beh.talk.length && rand() < 0.55) {
          // a small group talking, facing each other around the walkway point
          const size = Math.min(2 + Math.floor(rand() * 2), Math.max(2, pedCount - peds + 1));
          const scripts = talkingGroup(size, beh, rand);
          const a0 = rand() * Math.PI * 2;
          const r = size === 2 ? 0.55 : 0.7;
          for (let k = 0; k < size; k++) {
            const who = k === 0 ? ch : new Character(humans.length ? pick(humans) : tpl);
            if (k > 0) {
              this.group.add(who.root);
              peds++;
            }
            const a = a0 + (k / size) * Math.PI * 2 + (rand() - 0.5) * 0.3;
            who.root.position.set(p[0] + Math.sin(a) * r, p[1], p[2] + Math.cos(a) * r);
            who.root.rotation.y = a + Math.PI + (rand() - 0.5) * 0.25; // face the middle
            this.performers.push(new Performer(who, scripts[k], rand() * 1.5));
          }
          talking += size;
        } else {
          const o = ch.root;
          o.position.set(p[0] + (rand() - 0.5) * 1.2, p[1], p[2] + (rand() - 0.5) * 1.2);
          o.rotation.y = heading(i, 1) + (rand() < 0.5 ? Math.PI : 0) + (rand() - 0.5);
          const smoke = beh.smoke && rand() < 0.2 ? beh.smoke : null;
          if (smoke) ch.play(smoke, rand());
          else if (idleClips.length) ch.play(pick(idleClips), rand(), 0.9 + rand() * 0.2);
          this.idlers.push(ch);
        }
      }
    }
    // people on benches (cache.bin / scene2 benches near the centre)
    if (humans.length && beh.sit) {
      const seen = new Set<number>();
      for (const b of this.mission.batches)
        for (const pl of b.placements) {
          if (seen.has(pl.index)) continue;
          seen.add(pl.index);
          const bench = BENCHES.find((x) => x.model.test(pl.model));
          if (!bench) continue;
          const bp = new THREE.Vector3().setFromMatrixPosition(pl.matrix);
          if ((bp.x - centerLocal.x) ** 2 + (bp.z - centerLocal.z) ** 2 > r2 || Math.abs(bp.y - centerLocal.y) > 250) continue;
          if (rand() > this.benchShare) continue;
          const seats = bench.seats.filter(() => rand() < 0.6);
          if (!seats.length) seats.push(bench.seats[Math.floor(rand() * bench.seats.length)]);
          for (const x of seats) {
            const ch = new Character(pick(humans));
            this.group.add(ch.root);
            const m = new THREE.Matrix4().makeTranslation(x + (rand() - 0.5) * 0.1, bench.y, bench.z).premultiply(pl.matrix);
            const q = new THREE.Quaternion();
            m.decompose(ch.root.position, q, new THREE.Vector3());
            ch.root.quaternion.copy(q).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), bench.yaw));
            ch.root.scale.set(1, 1, 1);
            this.performers.push(new Performer(ch, benchSitter(beh, rand), rand() * 4));
            sitting++;
          }
        }
    }

    let nCars = 0;
    const carsByModel = new Map<ModelTemplate, Car[]>();
    if (cars.length && roads) {
      const cand = roads.pos
        .map((p, i) => i)
        .filter((i) => {
          const p = roads.pos[i];
          return (p.x - centerLocal.x) ** 2 + (p.z - centerLocal.z) ** 2 < r2 && Math.abs(p.y - centerLocal.y) < 250 && roads.next[i].length > 0;
        })
        .sort(() => rand() - 0.5);
      for (const i of cand) {
        if (nCars >= carCount) break;
        const p = roads.pos[i];
        if (!free(p.x, p.z, 9)) continue;
        const crand = rng(i * 2654435761);
        const to = pickNext(roads, i, crand);
        if (to < 0) continue;
        const next = pickNext(roads, to, crand);
        placed.push([p.x, p.z]);
        const tpl = pickWeighted().tpl;
        const maxSpeed = 10 + rand() * 5;
        const car: Car = { tpl, from: i, to, next, rand: crand, dist: rand() * 3, speed: maxSpeed * 0.7, maxSpeed, yaw: NaN, wheelAngle: rand() * 6, matrix: new THREE.Matrix4(), dir: new THREE.Vector3() };
        let list = carsByModel.get(tpl);
        if (!list) carsByModel.set(tpl, (list = []));
        list.push(car);
        nCars++;
      }
    }
    for (const [tpl, list] of carsByModel) this.addCarModel(tpl, list);

    for (const [tpl, mats] of byModel) this.addInstances(tpl, mats);
    const extra = [talking && `${talking} si povídá`, sitting && `${sitting} sedí na lavičkách`].filter(Boolean).join(", ");
    return `${peds + sitting} chodců (${walking} chodí${extra ? `, ${extra}` : ""}) a ${nCars} jezdících aut v okruhu ${radius} m`;
  }

  /** walkway neighbours of a point, without going straight back if there is another way */
  private walkTargets(i: number, prev: number): number[] {
    const pts = this.points!;
    const all = pts[i].links.map((l) => l.target).filter((t) => t !== i && (pts[t]?.type & 0xff) === 1);
    const forward = all.filter((t) => t !== prev);
    return forward.length ? forward : all;
  }

  private placeWalker(w: Walker, dt: number) {
    const pts = this.points!;
    const a = pts[w.from].position;
    const b = pts[w.to].position;
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    const len = Math.hypot(dx, dz) || 0.001;
    const t = Math.min(w.dist / len, 1);
    // keep a small sideways offset so people on the same path do not walk inside each other
    const sx = (dz / len) * w.side;
    const sz = (-dx / len) * w.side;
    w.ch.root.position.set(a[0] + dx * t + sx, a[1] + (b[1] - a[1]) * t, a[2] + dz * t + sz);
    const target = Math.atan2(dx, dz) + w.yawOffset;
    if (Number.isNaN(w.yaw)) w.yaw = target;
    else {
      let d = target - w.yaw;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      w.yaw += d * Math.min(1, dt * 5);
    }
    w.ch.root.rotation.y = w.yaw;
  }

  /** traffic as circles in three.js world space (front and back half of every car) */
  carCircles(out: { x: number; z: number; r: number }[] = []): { x: number; z: number; r: number }[] {
    out.length = 0;
    const p = new THREE.Vector3();
    for (const car of this.cars) {
      p.setFromMatrixPosition(car.matrix);
      for (const k of [-1.1, 1.1]) out.push({ x: p.x + car.dir.x * k, z: -(p.z + car.dir.z * k), r: 1.05 });
    }
    return out;
  }

  private addCarModel(tpl: ModelTemplate, cars: Car[]) {
    const parts: CarModel["parts"] = [];
    for (const part of tpl.parts) {
      if (part.billboardAxis !== undefined) continue;
      const lod = part.lods[0];
      if (!lod) continue;
      const mesh = new THREE.InstancedMesh(lod.geometry, lod.materials.length === 1 ? lod.materials[0] : lod.materials, cars.length);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false; // instances move
      mesh.userData.ambient = tpl.name;
      this.group.add(mesh);
      // wheels (WHL0, WHR1…) roll around their local x axis
      const wheel = /^wh[lr]\d/i.test(part.name);
      const box = lod.geometry.boundingBox;
      const radius = wheel && box ? Math.max(0.2, (box.max.y - box.min.y) / 2) : 0;
      parts.push({ mesh, matrix: part.matrix, wheelRadius: radius });
    }
    this.cars.push(...cars);
    this.carModels.push({ cars, parts });
  }

  private driveCars(dt: number) {
    const net = this.roads!;
    const P = net.pos;
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    for (const car of this.cars) {
      // keep distance to the car in front (any car ahead within a narrow cone)
      let limit = car.maxSpeed;
      if (net.speed[car.to] > 0) limit = Math.min(limit, net.speed[car.to] * 1.15);
      const pos = a.setFromMatrixPosition(car.matrix);
      for (const other of this.cars) {
        if (other === car) continue;
        b.setFromMatrixPosition(other.matrix).sub(pos);
        const ahead = b.dot(car.dir);
        if (ahead <= 0 || ahead > 18) continue;
        const side = Math.sqrt(Math.max(0, b.lengthSq() - ahead * ahead));
        if (side > 2) continue;
        limit = Math.min(limit, Math.max(0, (ahead - 7) * 1.2));
      }
      for (const ob of this.obstacles) {
        b.subVectors(ob, pos);
        const ahead = b.dot(car.dir);
        if (ahead <= 0 || ahead > 18) continue;
        const side = Math.sqrt(Math.max(0, b.lengthSq() - ahead * ahead));
        if (side < 2.2) limit = Math.min(limit, Math.max(0, (ahead - 7) * 1.2));
      }
      // raised drawbridge ahead
      for (const bl of this.blockers) {
        b.subVectors(bl, pos);
        const ahead = b.dot(car.dir);
        const d = Math.hypot(b.x, b.z);
        if (ahead > 0 && d < 60 && d > 22) limit = Math.min(limit, Math.max(0, Math.sqrt(2 * 5 * Math.max(0, d - 30))));
      }
      // traffic lights at the end of the lane
      const gate = net.gate[car.to];
      if (gate >= 0 && this.signals?.has(gate)) {
        const p0 = P[car.from], p1 = P[car.to];
        b.subVectors(p1, p0);
        const light = this.signals.light(gate, this.signals.group(gate, b));
        const left = Math.hypot(p1.x - p0.x, p1.z - p0.z) - car.dist;
        // orange: stop only if there is room to brake
        const mustStop = light === Light.Red || (light === Light.Orange && left > (car.speed * car.speed) / 12 + 1);
        if (mustStop && left > 0.5) limit = Math.min(limit, Math.max(0, Math.sqrt(2 * 5 * Math.max(0, left - 1.5)) - 0.3));
      }
      // slow down before sharp bends and turns at crossroads
      if (car.next >= 0) {
        const p0 = P[car.from], p1 = P[car.to], p2 = P[car.next];
        const d1 = Math.atan2(p1.x - p0.x, p1.z - p0.z);
        const d2 = Math.atan2(p2.x - p1.x, p2.z - p1.z);
        const turn = Math.abs(Math.atan2(Math.sin(d2 - d1), Math.cos(d2 - d1)));
        const left = Math.hypot(p1.x - p0.x, p1.z - p0.z) - car.dist;
        if (turn > 0.4 && left < 25) limit = Math.min(limit, Math.max(4, car.maxSpeed * (1 - turn / 2)));
      }
      car.speed += THREE.MathUtils.clamp(limit - car.speed, -8 * dt, 3 * dt);
      car.speed = Math.max(0, car.speed);
      car.dist += car.speed * dt;
      car.wheelAngle += (car.speed * dt) / 0.4;
      for (let guard = 0; guard < 4; guard++) {
        const p0 = P[car.from], p1 = P[car.to];
        const len = Math.hypot(p1.x - p0.x, p1.z - p0.z);
        if (car.dist < len || car.next < 0) break;
        car.dist -= len;
        car.from = car.to;
        car.to = car.next;
        car.next = pickNext(net, car.to, car.rand);
      }
      const p0 = P[car.from], p1 = P[car.to];
      const dx = p1.x - p0.x, dz = p1.z - p0.z;
      const len = Math.hypot(dx, dz) || 0.001;
      const t = Math.min(car.dist / len, 1);
      const target = Math.atan2(dx, dz);
      if (Number.isNaN(car.yaw)) car.yaw = target;
      else car.yaw += Math.atan2(Math.sin(target - car.yaw), Math.cos(target - car.yaw)) * Math.min(1, dt * 4);
      car.matrix.makeRotationY(car.yaw).setPosition(p0.x + dx * t, p0.y + (p1.y - p0.y) * t, p0.z + dz * t);
      car.dir.set(Math.sin(car.yaw), 0, Math.cos(car.yaw));
    }
    const m = new THREE.Matrix4();
    const spin = new THREE.Matrix4();
    for (const model of this.carModels) {
      for (const part of model.parts) {
        model.cars.forEach((car, k) => {
          m.multiplyMatrices(car.matrix, part.matrix);
          if (part.wheelRadius) m.multiply(spin.makeRotationX((car.wheelAngle * 0.4) / part.wheelRadius));
          part.mesh.setMatrixAt(k, m);
        });
        part.mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  /** per-frame animation + walking + driving */
  update(dt: number) {
    if (!this.walkers.length && !this.idlers.length && !this.cars.length && !this.performers.length && !this.reactions.length) return;
    dt = Math.min(dt, 0.1);
    if (this.cars.length) this.driveCars(dt);
    const pts = this.points ?? [];
    for (const w of this.walkers) {
      if (w.ch.dead) {
        w.ch.update(dt);
        continue;
      }
      w.dist += w.speed * dt;
      for (let guard = 0; guard < 4; guard++) {
        const a = pts[w.from].position;
        const b = pts[w.to].position;
        const len = Math.hypot(b[0] - a[0], b[2] - a[2]);
        if (w.dist < len) break;
        w.dist -= len;
        const next = this.walkTargets(w.to, w.from);
        w.from = w.to;
        w.to = next.length ? next[Math.floor(w.rand() * next.length)] : w.from;
      }
      this.placeWalker(w, dt);
      w.ch.update(dt);
    }
    for (const c of this.idlers) c.update(dt);
    for (const p of this.performers) p.update(dt);
    if (this.playerCar && this.reactionClips) this.react();
    for (const r of this.reactions) {
      if (r.ch.dead) {
        r.ch.update(dt);
        continue;
      }
      r.update(dt);
      if (r.done) {
        // stays where it ended up
        if (this.reactionClips?.idle) r.ch.play(this.reactionClips.idle, Math.random());
        this.idlers.push(r.ch);
      }
    }
    if (this.reactions.some((r) => r.done)) this.reactions = this.reactions.filter((r) => !r.done);
  }

  /** the moving traffic (model + mission-space matrix), for the car lights at night */
  get movingCars(): readonly { tpl: ModelTemplate; matrix: THREE.Matrix4 }[] {
    return this.cars;
  }

  /** how many people the car knocked down since the last call */
  takeHits(): number {
    const h = this.hits;
    this.hits = 0;
    return h;
  }

  /** people in the way of the player's car jump aside or get hit */
  private react() {
    const car = this.playerCar!;
    const clips = this.reactionClips!;
    const speed = Math.abs(car.speed);
    if (speed < 2) return;
    const dir = _dir.copy(car.dir).multiplyScalar(Math.sign(car.speed) || 1);
    const ahead = car.half + speed * 1.2 + 2;
    const check = (ch: Character): Reaction | null => {
      if (ch.dead) return null;
      const p = ch.root.position;
      const dx = p.x - car.pos.x;
      const dz = p.z - car.pos.z;
      if (dx * dx + dz * dz > (ahead + 3) ** 2 || Math.abs(p.y - car.pos.y) > 2.5) return null;
      const along = dx * dir.x + dz * dir.z;
      const lat = Math.abs(dx * dir.z - dz * dir.x);
      if (along > -car.half && along < car.half + 0.5 && lat < 1.15) {
        this.hits++;
        this.knocked++;
        return hitReaction(ch, clips, car.pos, dir, Math.random);
      }
      // coming at them: most jump aside in time, the rest stand frozen until the car arrives
      if (along > car.half && along < ahead && lat < 2.3 && !this.frozen.has(ch)) {
        if (Math.random() < 0.85) {
          this.dodged++;
          return dodgeReaction(ch, clips, car.pos, dir, Math.random);
        }
        this.frozen.add(ch);
      }
      return null;
    };
    for (let i = this.walkers.length - 1; i >= 0; i--) {
      const r = check(this.walkers[i].ch);
      if (r) {
        this.walkers.splice(i, 1);
        this.reactions.push(r);
      }
    }
    for (let i = this.idlers.length - 1; i >= 0; i--) {
      const r = check(this.idlers[i]);
      if (r) {
        this.idlers.splice(i, 1);
        this.reactions.push(r);
      }
    }
    for (let i = this.performers.length - 1; i >= 0; i--) {
      const r = check(this.performers[i].ch);
      if (r) {
        this.performers.splice(i, 1);
        this.reactions.push(r);
      }
    }
  }

  private addInstances(tpl: ModelTemplate, mats: THREE.Matrix4[]) {
    const tmp = new THREE.Matrix4();
    for (const part of tpl.parts) {
      if (part.billboardAxis !== undefined) continue;
      const lod = part.lods[0];
      if (!lod) continue;
      const mesh = new THREE.InstancedMesh(lod.geometry, lod.materials.length === 1 ? lod.materials[0] : lod.materials, mats.length);
      mats.forEach((m, k) => mesh.setMatrixAt(k, tmp.multiplyMatrices(m, part.matrix)));
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.userData.ambient = tpl.name;
      this.group.add(mesh);
    }
  }
}

const _dir = new THREE.Vector3();
