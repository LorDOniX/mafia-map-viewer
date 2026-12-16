// How pedestrians react to the player's car, with the game's own panic animations and their root-motion
// tracks (.tck, see formats/tck.ts) so the jumps and falls really move the person:
//  * a car coming at them → a dodge ("uskok front left", "uskok left back"… – the one that ends farthest
//    from the car's path), a scared look around, then running away ("panika run01b") and standing
//  * a car that hits them → knocked down ("srazenifront/back left/right": falling, lying and getting up in
//    one clip – paused while they lie), then running off
// After that they stay where they ended up and idle.
import * as THREE from "three";
import { trackAt, type RootTrack } from "../formats/tck.ts";
import type { CollisionWorld } from "./collision.ts";
import { loadClip, loadRootTrack, type Character, type CharacterClip } from "./characters.ts";

export interface Move {
  name: string;
  clip: CharacterClip;
  track: RootTrack | null;
  /** follow the track's heading too (the knock-downs' headings flip around while lying, so not those) */
  turn: boolean;
}

export interface ReactionClips {
  dodge: Move[];
  hitFront: Move[];
  hitBack: Move[];
  run: Move | null;
  look: Move | null;
  panicStand: Move[];
  idle: CharacterClip | null;
}

const DODGE = ["uskok front left", "uskok front right", "uskok back left", "uskok back right", "uskok left front", "uskok left back", "uskok right front", "uskok right back"];

async function move(name: string): Promise<Move | null> {
  const [clip, track] = await Promise.all([loadClip(name), loadRootTrack(name)]);
  return clip ? { name, clip, track, turn: !name.startsWith("srazeni") } : null;
}

let cache: Promise<ReactionClips> | null = null;
export function loadReactionClips(): Promise<ReactionClips> {
  cache ??= (async () => {
    const all = async (names: string[]) => (await Promise.all(names.map(move))).filter((m): m is Move => !!m);
    const [dodge, hitFront, hitBack, run, look, panicStand, idle] = await Promise.all([
      all(DODGE),
      all(["srazenifrontleft", "srazenifrontright"]),
      all(["srazenibackleft", "srazenibackright"]),
      move("panika run01b"),
      move("panika rozhlizeni01"),
      all(["panika stoj stativ01a", "panika stoj stativ02a"]),
      loadClip("stuj"),
    ]);
    return { dodge, hitFront, hitBack, run, look, panicStand, idle };
  })();
  return cache;
}

interface Step {
  move: Move;
  /** times to play it (running) */
  repeat: number;
  /** seconds to stay on its last frame afterwards */
  hold: number;
  /** stop the clip at this time for `pause` seconds (lying on the ground half-way through a knock-down) */
  pauseAt?: number;
  pause?: number;
  /** turn to this mission-space yaw before it starts (running away) */
  face?: number;
}

/** walls and ground, so nobody jumps or runs into a building (set while driving/walking) */
let world: CollisionWorld | null = null;
export function setReactionWorld(w: CollisionWorld | null) {
  world = w;
}

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _r = { x: 0, y: 0, z: 0, yaw: 0 };

/** a person's reaction, played step by step; the person is driven by it until `done` */
export class Reaction {
  readonly ch: Character;
  done = false;
  /** knocked down (for the status line) */
  readonly hit: boolean;
  private steps: Step[];
  private t = 0;
  private paused = 0;
  private rep = 0;
  private readonly origin = new THREE.Vector3();
  private yaw0 = 0;

  constructor(ch: Character, steps: Step[], hit: boolean) {
    this.ch = ch;
    this.steps = steps;
    this.hit = hit;
    this.begin();
  }

  private begin() {
    const s = this.steps[0];
    if (!s) {
      this.done = true;
      return;
    }
    if (s.face !== undefined && this.rep === 0) this.ch.root.rotation.y = s.face;
    this.origin.copy(this.ch.root.position);
    this.yaw0 = this.ch.root.rotation.y;
    this.t = 0;
    this.paused = 0;
    this.ch.playOnce(s.move.clip, 1, this.rep ? 0.05 : 0.15);
  }

  update(dt: number) {
    if (this.done) return;
    const s = this.steps[0];
    if (s.pauseAt !== undefined && this.t >= s.pauseAt && this.paused < (s.pause ?? 0)) {
      this.paused += dt;
      return;
    }
    this.t += dt;
    const len = s.move.clip.clip.duration;
    if (s.move.track) {
      const m = trackAt(s.move.track, Math.min(this.t, len) * 1000, _r);
      _v.set(m.x, 0, m.z).applyAxisAngle(UP, this.yaw0);
      const root = this.ch.root.position;
      const x = this.origin.x + _v.x;
      const z = this.origin.z + _v.z;
      // mission space → world: z flipped
      if (world && (x !== root.x || z !== root.z) && world.blocked(x, root.y, -z, 0.3)) {
        if (s.repeat > 1) {
          // running into a wall: stop running
          this.rep = 0;
          this.steps.shift();
          this.begin();
          return;
        }
        // a jump or a fall against a wall: stays at the wall
        this.origin.x += root.x - x;
        this.origin.z += root.z - z;
      } else {
        const g = world?.groundAt(x, -z, root.y + 0.6);
        root.set(x, g != null && Math.abs(g - root.y) < 0.6 ? g : root.y, z);
      }
      if (s.move.turn) this.ch.root.rotation.y = this.yaw0 + m.yaw;
    }
    this.ch.update(dt);
    if (this.t < len + s.hold) return;
    if (++this.rep < s.repeat) {
      this.begin();
      return;
    }
    this.rep = 0;
    this.steps.shift();
    this.begin();
  }
}

/** where a move ends (mission space) when started at pos facing yaw */
function endOf(m: Move, pos: THREE.Vector3, yaw: number, out: THREE.Vector3): THREE.Vector3 {
  if (!m.track) return out.copy(pos);
  const r = trackAt(m.track, 1e9, _r);
  return out.set(r.x, 0, r.z).applyAxisAngle(UP, yaw).add(pos);
}

/** lateral distance of p from the line through c along unit dir (XZ) */
function lateral(p: THREE.Vector3, c: THREE.Vector3, dir: THREE.Vector3): number {
  return Math.abs((p.x - c.x) * dir.z - (p.z - c.z) * dir.x);
}

const pick = <T,>(l: T[], rand: () => number) => l[Math.floor(rand() * l.length)];

/** yaw (mission space, about +y) that makes the model look along dir */
const yawOf = (dir: THREE.Vector3) => Math.atan2(dir.x, dir.z);

export function dodgeReaction(ch: Character, clips: ReactionClips, carPos: THREE.Vector3, carDir: THREE.Vector3, rand: () => number): Reaction | null {
  if (!clips.dodge.length) return null;
  const pos = ch.root.position;
  const yaw = ch.root.rotation.y;
  // the jump that ends farthest from the car's path
  let best = clips.dodge[0];
  let bestD = -1;
  const e = new THREE.Vector3();
  for (const m of clips.dodge) {
    const d = lateral(endOf(m, pos, yaw, e), carPos, carDir) + rand() * 0.2;
    if (d > bestD) {
      bestD = d;
      best = m;
    }
  }
  const steps: Step[] = [{ move: best, repeat: 1, hold: 0 }];
  addFlight(steps, clips, endOf(best, pos, yaw, e), carPos, carDir, rand);
  return new Reaction(ch, steps, false);
}

export function hitReaction(ch: Character, clips: ReactionClips, carPos: THREE.Vector3, carDir: THREE.Vector3, rand: () => number): Reaction | null {
  const yaw = ch.root.rotation.y;
  const facing = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
  // the car comes at the face or at the back
  const front = facing.dot(carDir) < 0;
  const list = front ? clips.hitFront : clips.hitBack;
  if (!list.length) return null;
  const m = pick(list, rand);
  // squarely hit: turned to the car, or with the back to it
  const face = yawOf(front ? _v.copy(carDir).negate() : carDir);
  // the clips have the fall, lying and getting up in one; they lie a while longer in between
  const lying = m.name === "srazenibackright" ? 1.6 : 1.3;
  const steps: Step[] = [{ move: m, repeat: 1, hold: 0, face, pauseAt: lying, pause: 1.5 + rand() * 3 }];
  const e = new THREE.Vector3();
  addFlight(steps, clips, endOf(m, ch.root.position, face, e), carPos, carDir, rand);
  return new Reaction(ch, steps, true);
}

/** look around, run away from the car's path, stand in panic, then back to standing */
function addFlight(steps: Step[], clips: ReactionClips, at: THREE.Vector3, carPos: THREE.Vector3, carDir: THREE.Vector3, rand: () => number) {
  if (clips.run) {
    // away from the car's line, a bit along its direction
    const side = Math.sign((at.x - carPos.x) * carDir.z - (at.z - carPos.z) * carDir.x) || 1;
    const away = new THREE.Vector3(carDir.z * side, 0, -carDir.x * side).addScaledVector(carDir, 0.4).normalize();
    // a wall there (a sidewalk along a building) → the freest of a few directions further along the car's way
    if (world && freeRun(at, away) < 5) {
      let best = freeRun(at, away);
      for (const turn of [0.6, 1.1, 1.6, -0.6]) {
        const d = new THREE.Vector3(carDir.z * side, 0, -carDir.x * side).applyAxisAngle(UP, -side * turn);
        const free = freeRun(at, d);
        if (free > best + 0.5) {
          best = free;
          away.copy(d);
        }
      }
    }
    steps.push({ move: clips.run, repeat: 2 + Math.floor(rand() * 2), hold: 0, face: yawOf(away) + (rand() - 0.5) * 0.3 });
  }
  if (clips.panicStand.length) steps.push({ move: pick(clips.panicStand, rand), repeat: 1, hold: 0 });
  else if (clips.look) steps.push({ move: clips.look, repeat: 1, hold: 0 });
}

/** metres a person can run from p (mission space) along dir before a wall, up to 8 */
function freeRun(p: THREE.Vector3, dir: THREE.Vector3): number {
  if (!world) return 8;
  for (let d = 0.5; d <= 8; d += 0.5) if (world.blocked(p.x + dir.x * d, p.y, -(p.z + dir.z * d), 0.3)) return d - 0.5;
  return 8;
}
