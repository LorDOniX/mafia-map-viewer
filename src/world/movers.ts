// Moving map objects that are not trams or cars:
//  * clocks – frames "Mala" / "Velka" / "Sekundova" (airport tower rucky.4ds in mise10-letiste,
//    bank clocks xhodiny 4.4ds in mise19-banka) follow the viewer's time of day
//  * planes – scene2 special type 22 (letadylko.4ds, the UFO in FREERIDE extreme). The mission
//    scripts start them with `airplane_start` and they fly along the check.bin points of type 4 that
//    hang in the air (y ≈ 32 m around the airport). Special data (69 B): u8 1, f32, f32 max speed m/s, …
//  * railway wagons – special type 30 (vagcisterna.4ds in mise15-pristav): the player's car pushes
//    them along their own axis, they roll on and slow down
import * as THREE from "three";
import { fetchGameFile, type ModelTemplate, type ModelPart } from "./assets.ts";
import type { PlacementInfo } from "./batches.ts";
import type { LoadedMission } from "./mission.ts";
import { CLOCK_HAND } from "./mission.ts";
import { parseCheckBin } from "../formats/navigation.ts";
import { railNet } from "./lanes.ts";

type Kind = "clock" | "plane" | "wagon";

interface Spinner {
  mesh: THREE.Mesh;
  base: THREE.Matrix4;
  axis: THREE.Vector3;
  /** clock: angle of the hand in its rest pose, clockwise from 12 */
  rest: number;
  hand: "mala" | "velka" | "sekundova" | "prop" | "wheel";
  /** clock: axis still to be found against the wall behind it */
  probe?: THREE.Vector3;
}

interface Mover {
  kind: Kind;
  name: string;
  group: THREE.Group;
  start: THREE.Matrix4;
  spinners: Spinner[];
  // planes
  ufo: boolean;
  flying: boolean;
  onGround: boolean;
  speed: number;
  cruise: number;
  pos: THREE.Vector3;
  heading: number;
  bank: number;
  pitch: number;
  target: number;
  circle: THREE.Vector3 | null;
  sound: THREE.PositionalAudio | null;
  // wagons
  axis: THREE.Vector3;
  origin: THREE.Vector3;
  offset: number;
  vel: number;
  half: number;
  /** rail under the wagon (check.bin type 4 chain), positions along it */
  track: { pts: THREE.Vector3[]; cum: number[] } | null;
  s0: number;
  /** model forward points against the track direction */
  backwards: boolean;
  startQuat: THREE.Quaternion;
  startAxis: THREE.Vector3;
  blocked: boolean;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _e = new THREE.Euler();
const ONE = new THREE.Vector3(1, 1, 1);

/** average normal and centroid of a part's LOD 0 (frame space) */
function partShape(part: ModelPart) {
  const g = part.lods[0]?.geometry;
  const n = new THREE.Vector3();
  const c = new THREE.Vector3();
  const box = new THREE.Box3();
  if (!g) return { n, c, box };
  const pos = g.getAttribute("position");
  const nor = g.getAttribute("normal");
  for (let i = 0; i < pos.count; i++) {
    _v.fromBufferAttribute(pos, i);
    c.add(_v);
    box.expandByPoint(_v);
    if (nor) n.add(_w.fromBufferAttribute(nor, i));
  }
  if (pos.count) c.divideScalar(pos.count);
  return { n, c, box };
}

/** axis of the thinnest box extent */
function thinAxis(box: THREE.Box3): THREE.Vector3 {
  const s = box.getSize(new THREE.Vector3());
  if (s.x <= s.y && s.x <= s.z) return new THREE.Vector3(1, 0, 0);
  if (s.y <= s.z) return new THREE.Vector3(0, 1, 0);
  return new THREE.Vector3(0, 0, 1);
}

export class Movers {
  readonly group = new THREE.Group();
  private readonly list: Mover[] = [];
  private readonly mission: LoadedMission;
  private air: { pos: THREE.Vector3[]; next: number[][] } | null = null;
  private listener: THREE.AudioListener | null = null;
  private secondsOffset = 0;
  private needProbe = true;

  constructor(mission: LoadedMission) {
    this.mission = mission;
    this.group.name = "movers";
    mission.layers.objects.add(this.group);
  }

  get clocks() {
    return this.list.filter((m) => m.kind === "clock").length;
  }
  get planes() {
    return this.list.filter((m) => m.kind === "plane").length;
  }
  get wagons() {
    return this.list.filter((m) => m.kind === "wagon").length;
  }
  get flying() {
    return this.list.some((m) => m.kind === "plane" && m.flying);
  }

  async init(defs: { tpl: ModelTemplate; placement: PlacementInfo; kind: Kind }[], listener: THREE.AudioListener | null) {
    this.listener = listener;
    for (const d of defs) this.list.push(this.build(d.tpl, d.placement, d.kind));
    if (this.planes || this.wagons) {
      const buf = await fetchGameFile(`missions/${this.mission.name}/check.bin`);
      if (buf) {
        const net = railNet(parseCheckBin(buf));
        if (net.pos.length) this.air = net;
      }
    }
    if (this.air) for (const m of this.list) if (m.kind === "wagon") this.attachTrack(m, this.air);
  }

  private build(tpl: ModelTemplate, placement: PlacementInfo, kind: Kind): Mover {
    const group = new THREE.Group();
    group.name = placement.name;
    group.matrixAutoUpdate = false;
    group.matrix.copy(placement.matrix);
    group.userData.placement = placement;
    this.group.add(group);
    const spinners: Spinner[] = [];
    const up = new THREE.Vector3();
    for (const part of tpl.parts) {
      if (part.billboardAxis !== undefined) continue;
      const lod = part.lods[0];
      if (!lod) continue;
      const mesh = new THREE.Mesh(lod.geometry, lod.materials.length === 1 ? lod.materials[0] : lod.materials);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(part.matrix);
      mesh.name = part.name;
      group.add(mesh);
      const name = part.name.toLowerCase();
      if (kind === "clock" && CLOCK_HAND.test(name)) {
        const { n, c, box } = partShape(part);
        // front = where the faces look; a double-sided hand averages out → thinnest axis
        const count = part.lods[0]?.geometry.getAttribute("position").count ?? 1;
        const axis = n.length() > 0.1 * count ? n.clone().normalize() : thinAxis(box);
        // "up" (model +y) in frame space, in the plane of the dial
        _q.setFromRotationMatrix(_m.extractRotation(part.matrix)).invert();
        up.set(0, 1, 0).applyQuaternion(_q);
        up.addScaledVector(axis, -up.dot(axis)).normalize();
        const d = c.clone().addScaledVector(axis, -c.dot(axis));
        const rest = Math.atan2(_v.crossVectors(up, d).dot(axis), up.dot(d));
        spinners.push({ mesh, base: part.matrix.clone(), axis, rest, hand: name as Spinner["hand"], probe: c.clone() });
      } else if (kind === "plane" && /^vrt/.test(name)) {
        spinners.push({ mesh, base: part.matrix.clone(), axis: thinAxis(partShape(part).box), rest: 0, hand: "prop" });
      } else if (kind === "wagon" && /^kolo/.test(name)) {
        spinners.push({ mesh, base: part.matrix.clone(), axis: new THREE.Vector3(1, 0, 0), rest: 0, hand: "wheel" });
      }
    }
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scl = new THREE.Vector3();
    placement.matrix.decompose(pos, quat, scl);
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(quat);
    let cruise = 30;
    const so = this.mission.scene2.objects.find((o) => o.name === placement.name);
    const data = so?.specialData;
    if (data && data.length >= 9) cruise = THREE.MathUtils.clamp(new DataView(data.buffer, data.byteOffset).getFloat32(5, true), 15, 60) * 1.4;
    const box = new THREE.Box3();
    for (const part of tpl.parts) {
      const g = part.lods[0]?.geometry;
      if (!g) continue;
      g.boundingBox ?? g.computeBoundingBox();
      box.union(new THREE.Box3().copy(g.boundingBox!).applyMatrix4(part.matrix));
    }
    return {
      kind,
      name: placement.name,
      group,
      start: placement.matrix.clone(),
      spinners,
      ufo: /ufo/i.test(tpl.name),
      flying: false,
      onGround: false,
      speed: 0,
      cruise,
      pos,
      heading: Math.atan2(fwd.x, fwd.z),
      bank: 0,
      pitch: 0,
      target: -1,
      circle: null,
      sound: null,
      axis: fwd.clone().setY(0).normalize(),
      origin: pos.clone(),
      offset: 0,
      vel: 0,
      half: box.isEmpty() ? 5 : (box.max.z - box.min.z) / 2,
      track: null,
      s0: 0,
      backwards: false,
      startQuat: quat.clone(),
      startAxis: fwd.clone().setY(0).normalize(),
      blocked: false,
    };
  }

  /** the rail under a wagon: the type-4 chain through the nearest point, both ways, as a polyline */
  private attachTrack(m: Mover, net: { pos: THREE.Vector3[]; next: number[][] }) {
    let i0 = -1;
    let best = 6 * 6;
    net.pos.forEach((q, i) => {
      const d = (q.x - m.pos.x) ** 2 + (q.z - m.pos.z) ** 2;
      if (d < best && Math.abs(q.y - m.pos.y) < 3) {
        best = d;
        i0 = i;
      }
    });
    if (i0 < 0) return;
    const prev = new Map<number, number>();
    net.next.forEach((n, i) => n.forEach((j) => prev.has(j) || prev.set(j, i)));
    const fwd: number[] = [];
    const seen = new Set([i0]);
    for (let i = net.next[i0][0]; i !== undefined && !seen.has(i) && fwd.length < 60; i = net.next[i][0]) {
      seen.add(i);
      fwd.push(i);
    }
    const back: number[] = [];
    for (let i = prev.get(i0); i !== undefined && !seen.has(i) && back.length < 60; i = prev.get(i)) {
      seen.add(i);
      back.push(i);
    }
    const pts = [...back.reverse(), i0, ...fwd].map((i) => net.pos[i]);
    if (pts.length < 2) return;
    const cum = [0];
    for (let k = 1; k < pts.length; k++) cum.push(cum[k - 1] + pts[k].distanceTo(pts[k - 1]));
    // project the wagon onto the polyline
    let bestS = 0;
    let bestD = Infinity;
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1], b = pts[k];
      const ab = _v.subVectors(b, a);
      const len = ab.length() || 1;
      const t = THREE.MathUtils.clamp(_w.subVectors(m.pos, a).dot(ab) / (len * len), 0, 1);
      const d = _w.copy(a).addScaledVector(ab, t).distanceToSquared(m.pos);
      if (d < bestD) {
        bestD = d;
        bestS = cum[k - 1] + t * len;
      }
    }
    m.track = { pts, cum };
    m.s0 = bestS;
    const tan = this.trackAt(m, bestS, _v.set(0, 0, 0)).tangent;
    m.backwards = tan.dot(m.startAxis) < 0;
  }

  private trackAt(m: Mover, s: number, out: THREE.Vector3): { pos: THREE.Vector3; tangent: THREE.Vector3 } {
    const { pts, cum } = m.track!;
    let k = 1;
    while (k < pts.length - 1 && cum[k] < s) k++;
    const a = pts[k - 1], b = pts[k];
    const len = cum[k] - cum[k - 1] || 1;
    const t = THREE.MathUtils.clamp((s - cum[k - 1]) / len, 0, 1);
    out.lerpVectors(a, b, t);
    return { pos: out, tangent: new THREE.Vector3().subVectors(b, a).setY(0).normalize() };
  }

  /** start every plane (or bring them back when they fly) */
  togglePlanes(): boolean {
    const fly = !this.flying;
    for (const m of this.list) {
      if (m.kind !== "plane") continue;
      if (fly) this.takeOff(m);
      else this.park(m);
    }
    return fly;
  }

  private takeOff(m: Mover) {
    m.flying = true;
    m.start.decompose(m.pos, _q, _v);
    _w.set(0, 0, 1).applyQuaternion(_q);
    m.heading = Math.atan2(_w.x, _w.z);
    // a plane standing on the ground (mise16 airport) rolls first; the ones the mission hangs in the air fly at once
    m.onGround = !m.ufo && this.parked(m.pos);
    m.speed = m.onGround ? 0 : m.cruise * 0.8;
    m.target = m.ufo ? -1 : this.nearestAir(m);
    // the UFO waits deep under the map until the script calls it → circle high over that spot
    m.circle = m.target < 0 ? m.pos.clone().setY(m.ufo ? Math.max(m.pos.y, 0) : m.pos.y) : null;
    if (this.listener && !m.sound) void this.attachSound(m);
    else if (m.sound && !m.sound.isPlaying) m.sound.play();
  }

  private park(m: Mover) {
    m.flying = false;
    m.group.matrix.copy(m.start);
    m.sound?.stop();
  }

  private async attachSound(m: Mover) {
    const buf = await fetchGameFile(`sounds/${m.ufo ? "ufo_1.wav" : "16b_letadlo.wav"}`);
    if (!buf || !this.listener || !m.flying) return;
    try {
      const audio = await this.listener.context.decodeAudioData(buf.slice(0));
      const s = new THREE.PositionalAudio(this.listener);
      s.setBuffer(audio);
      s.setLoop(true);
      s.setRefDistance(40);
      s.setRolloffFactor(1.2);
      s.setVolume(1);
      m.group.add(s);
      m.sound = s;
      s.play();
    } catch {
      /* no sound */
    }
  }

  /**
   * true when the plane stands on the ground: the mission's route points (type 4) hang ~30 m above
   * the airfield, a parked plane sits well below the lowest of them (trams in the same graph are far)
   */
  private parked(p: THREE.Vector3): boolean {
    if (!this.air) return false;
    let minY = Infinity;
    for (const q of this.air.pos) if ((q.x - p.x) ** 2 + (q.z - p.z) ** 2 < 1500 * 1500) minY = Math.min(minY, q.y);
    return minY !== Infinity && p.y < minY - 15;
  }

  /** nearest check.bin point that hangs in the air (15 m above the plane on the ground / near its altitude) */
  private nearestAir(m: Mover): number {
    const net = this.air;
    if (!net) return -1;
    let best = -1;
    let bestD = 2500 * 2500;
    // only points well above the ground – the same graph holds the tram rails
    const minY = m.onGround ? m.pos.y + 15 : m.pos.y - 25;
    net.pos.forEach((q, i) => {
      if (q.y < minY || !net.next[i].length) return;
      const d = (q.x - m.pos.x) ** 2 + (q.z - m.pos.z) ** 2;
      // prefer points ahead of the nose
      const ahead = (q.x - m.pos.x) * Math.sin(m.heading) + (q.z - m.pos.z) * Math.cos(m.heading);
      const score = d * (ahead > 0 ? 1 : 3);
      if (score < bestD) {
        bestD = score;
        best = i;
      }
    });
    return best;
  }

  private fly(m: Mover, dt: number) {
    const net = this.air;
    let tx: number, ty: number, tz: number;
    if (m.onGround) {
      // take-off run straight ahead
      m.speed = Math.min(m.cruise, m.speed + 4 * dt);
      tx = m.pos.x + Math.sin(m.heading) * 100;
      tz = m.pos.z + Math.cos(m.heading) * 100;
      ty = m.pos.y + (m.speed > m.cruise * 0.7 ? 30 : 0);
      if (m.speed > m.cruise * 0.7 && m.pos.y > m.start.elements[13] + 3) m.onGround = false;
    } else if (net && m.target >= 0) {
      const t = net.pos[m.target];
      tx = t.x;
      ty = t.y;
      tz = t.z;
      if ((t.x - m.pos.x) ** 2 + (t.z - m.pos.z) ** 2 < 70 * 70) m.target = net.next[m.target][0] ?? -1;
      m.speed += THREE.MathUtils.clamp(m.cruise - m.speed, -3 * dt, 3 * dt);
    } else {
      // no route: circle over the starting point
      const c = (m.circle ??= m.pos.clone());
      const a = Math.atan2(m.pos.x - c.x, m.pos.z - c.z) + 0.35;
      tx = c.x + Math.sin(a) * 450;
      tz = c.z + Math.cos(a) * 450;
      ty = c.y + 120;
      m.speed += THREE.MathUtils.clamp(m.cruise - m.speed, -3 * dt, 3 * dt);
    }
    // steer: turn towards the target, bank into the turn, climb / sink towards its height
    const want = Math.atan2(tx - m.pos.x, tz - m.pos.z);
    let dh = want - m.heading;
    dh = Math.atan2(Math.sin(dh), Math.cos(dh));
    const turn = m.onGround ? 0 : THREE.MathUtils.clamp(dh * 1.2, -0.45, 0.45);
    m.heading += turn * dt;
    const climbMax = m.ufo ? 25 : 7;
    const vy = m.onGround && m.speed < m.cruise * 0.7 ? 0 : THREE.MathUtils.clamp((ty - m.pos.y) * 0.5, -climbMax, climbMax);
    m.pos.x += Math.sin(m.heading) * m.speed * dt;
    m.pos.z += Math.cos(m.heading) * m.speed * dt;
    m.pos.y += vy * dt;
    const k = Math.min(1, dt * 2);
    m.bank += ((m.ufo ? 0 : -turn * 1.4) - m.bank) * k;
    m.pitch += (Math.atan2(vy, Math.max(5, m.speed)) - m.pitch) * k;
    // model forward = +z; mission space is left-handed, the root mirrors z
    _e.set(-m.pitch, m.heading, m.bank, "YXZ");
    _q.setFromEuler(_e);
    if (m.ufo) _q.multiply(new THREE.Quaternion().setFromAxisAngle(_v.set(0, 1, 0), (performance.now() / 1000) * 1.5));
    m.group.matrix.compose(m.pos, _q, ONE);
  }

  /**
   * hour = viewer time of day (0–24); playerCar = the driven car in WORLD space (pos, heading, speed)
   */
  update(dt: number, hour: number, playerCar: { pos: THREE.Vector3; heading: number; speed: number } | null) {
    dt = Math.min(dt, 0.1);
    const secs = (performance.now() / 1000 + this.secondsOffset) % 60;
    if (this.needProbe) this.probeClocks();
    for (const m of this.list) {
      if (m.kind === "plane" && m.flying) this.fly(m, dt);
      if (m.kind === "wagon") this.roll(m, dt, playerCar);
      for (const s of m.spinners) {
        let a = 0;
        if (s.hand === "mala") a = ((hour % 12) / 12) * Math.PI * 2;
        else if (s.hand === "velka") a = ((hour * 60) % 60 / 60) * Math.PI * 2;
        else if (s.hand === "sekundova") a = (Math.floor(secs) / 60) * Math.PI * 2;
        else if (s.hand === "prop") a = m.flying ? (performance.now() / 1000) * 40 : 0;
        else if (s.hand === "wheel") a = m.offset / 0.48;
        s.mesh.matrix.multiplyMatrices(s.base, _m.makeRotationAxis(s.axis, a - s.rest));
      }
    }
  }

  private roll(m: Mover, dt: number, car: { pos: THREE.Vector3; heading: number; speed: number } | null) {
    if (car) {
      // car in mission space
      _v.set(car.pos.x, car.pos.y, -car.pos.z);
      const rel = _w.subVectors(_v, m.pos);
      const along = rel.dot(m.axis);
      const side = Math.sqrt(Math.max(0, rel.lengthSq() - along * along - rel.y * rel.y));
      // car heading → mission-space velocity along the wagon axis
      const vx = Math.sin(car.heading) * car.speed;
      const vz = -Math.cos(car.heading) * car.speed;
      const vAlong = vx * m.axis.x + vz * m.axis.z;
      const reach = m.half + 2.3; // wagon half length + car half length
      if (side < 1.9 && Math.abs(along) < reach && Math.abs(along) > m.half - 0.5 && Math.abs(rel.y) < 3) {
        // pushed from an end: keep clear of the bumper and take over the car's speed
        const dir = along < 0 ? 1 : -1;
        const pen = reach - Math.abs(along);
        m.offset += dir * pen;
        if (dir * vAlong > dir * m.vel) m.vel = THREE.MathUtils.clamp(vAlong, -8, 8); // a loaded tank wagon is heavy
        this.placeWagon(m);
      }
    }
    // wagons push each other (same track, equal mass: swap speeds) and never overlap
    for (const o of this.list) {
      if (o === m || o.kind !== "wagon") continue;
      const rel = _w.subVectors(o.pos, m.pos);
      const along = rel.dot(m.axis);
      if (rel.lengthSq() - along * along > 4) continue;
      const gap = Math.abs(along) - m.half - o.half;
      const closing = along > 0 ? m.vel - o.vel : o.vel - m.vel;
      if (gap < 0.2 && closing > 0) {
        const t = m.vel;
        m.vel = o.vel;
        o.vel = t;
      }
      if (gap < 0) {
        m.offset += (along > 0 ? 1 : -1) * gap; // back off by the overlap
        if (o.blocked) {
          m.vel = 0;
          m.blocked = true;
        }
        this.placeWagon(m);
      }
    }
    if (Math.abs(m.vel) < 0.01) {
      m.vel = 0;
      return;
    }
    m.vel -= Math.sign(m.vel) * Math.min(Math.abs(m.vel), 0.8 * dt);
    m.offset += m.vel * dt;
    this.placeWagon(m);
  }

  /** put a wagon at its offset: along the rail (stops at the buffers) or straight on (no rail found, ±80 m) */
  private placeWagon(m: Mover) {
    if (m.track) {
      const total = m.track.cum[m.track.cum.length - 1];
      const sign = m.backwards ? -1 : 1;
      const s = THREE.MathUtils.clamp(m.s0 + sign * m.offset, m.half, total - m.half);
      m.blocked = s !== m.s0 + sign * m.offset; // at the buffer stop
      if (m.blocked) m.vel = 0;
      m.offset = (s - m.s0) * sign;
      const { tangent } = this.trackAt(m, s, m.pos);
      m.pos.y = m.origin.y; // keep the wagon's own height above the rail points
      m.axis.copy(tangent).multiplyScalar(sign);
      const turn = Math.atan2(m.axis.x, m.axis.z) - Math.atan2(m.startAxis.x, m.startAxis.z);
      _q.setFromAxisAngle(_v.set(0, 1, 0), turn).multiply(m.startQuat);
      m.group.matrix.compose(m.pos, _q, ONE);
    } else {
      m.offset = THREE.MathUtils.clamp(m.offset, -80, 80);
      m.blocked = Math.abs(m.offset) >= 80;
      if (m.blocked) m.vel = 0;
      m.pos.copy(m.origin).addScaledVector(m.axis, m.offset);
      m.group.matrix.copy(m.start).setPosition(m.pos);
    }
  }

  /**
   * The hands' own faces do not tell which way the dial looks (they are thin sticks), so find the wall
   * behind them: cast short horizontal rays from the pivot, the nearest hit is the dial; the hands turn
   * around the opposite direction. Runs once, after the first frame (world matrices ready).
   */
  private probeClocks() {
    this.needProbe = false;
    const targets = [this.mission.layers.scene4ds, this.mission.layers.objects];
    const ray = new THREE.Raycaster();
    ray.far = 1.5;
    const inv = new THREE.Matrix4();
    if (this.list.some((m) => m.kind === "clock")) this.mission.root.updateMatrixWorld(true);
    for (const m of this.list) {
      if (m.kind !== "clock") continue;
      const hands = m.spinners.filter((s) => s.probe);
      if (!hands.length) continue;
      const pivot = new THREE.Vector3().setFromMatrixPosition(hands[0].mesh.matrixWorld);
      let best: THREE.Vector3 | null = null;
      let bestD = Infinity;
      const own = new Set(hands.map((h) => h.mesh));
      for (let k = 0; k < 24; k++) {
        const a = (k / 24) * Math.PI * 2;
        const dir = new THREE.Vector3(Math.sin(a), 0, Math.cos(a));
        ray.set(pivot, dir);
        const hit = ray.intersectObjects(targets, true).find((h) => !own.has(h.object as THREE.Mesh));
        if (hit && hit.distance < bestD) {
          bestD = hit.distance;
          best = dir;
        }
      }
      if (!best) continue;
      for (const h of hands) {
        // world "out of the wall" → frame space of the hand (its matrixWorld includes the mirror)
        inv.copy(h.mesh.matrixWorld).invert();
        const axis = best.clone().negate().transformDirection(inv).normalize();
        _q.setFromRotationMatrix(_m.extractRotation(h.base)).invert();
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(_q);
        up.addScaledVector(axis, -up.dot(axis)).normalize();
        const c = h.probe!;
        const d = c.clone().addScaledVector(axis, -c.dot(axis));
        h.axis.copy(axis);
        h.rest = Math.atan2(_v.crossVectors(up, d).dot(axis), up.dot(d));
        h.probe = undefined;
      }
    }
  }

  /** wagon sides as round obstacles for the driven car (world XZ); its ends stay open – there it pushes */
  circles(out: { x: number; z: number; r: number }[], car: THREE.Vector3) {
    for (const m of this.list) {
      if (m.kind !== "wagon") continue;
      _v.set(car.x, car.y, -car.z).sub(m.pos);
      if (!m.blocked && Math.abs(_v.dot(m.axis)) > m.half - 0.5) continue;
      for (let k = -m.half + 1.4; k <= m.half - 1.4 + 0.01; k += (m.half * 2 - 2.8) / 3) out.push({ x: m.pos.x + m.axis.x * k, z: -(m.pos.z + m.axis.z * k), r: 1.5 });
    }
    return out;
  }

  /** world position + forward of the first flying plane (chase camera) */
  flyingPlane(pos: THREE.Vector3, fwd: THREE.Vector3): boolean {
    const m = this.list.find((x) => x.kind === "plane" && x.flying);
    if (!m) return false;
    pos.copy(m.pos);
    fwd.set(Math.sin(m.heading), 0, Math.cos(m.heading));
    this.group.localToWorld(pos);
    fwd.z = -fwd.z;
    return true;
  }

  dispose() {
    for (const m of this.list) {
      m.sound?.stop();
      m.sound?.disconnect();
    }
    this.group.removeFromParent();
  }
}
