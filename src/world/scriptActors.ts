// The mission's own scripts for its characters (scene2 special type 27, see formats/script.ts), run by a
// small interpreter that understands the commands civilians use to look alive:
//   flow      label / goto / gosub / return / end, let flt[n] = …, rnd, if flt[n]=x, a, b, iffltinrange, wait
//   actors    findactor / findframe (names), dim_* (ignored)
//   animation enemy_playanim "X.i3d"[, n] (looped; with n once, flt[n] = its length in ms), person_playanim,
//             enemy_stopanim, ENEMY_CHANGEANIM "walk1.i3d", "walk woman1.i3d"
//   moving    enemy_move N – walks along the check.bin walkways to the point whose id is N (the numbered
//             points are the scripts' waypoints), enemy_lookto N – turns to it, enemy_wait – waits for both
//   talking   enemy_talk [actor,] id / human_talk actor, id – the recording sounds/NNNNNNNN.wav (A0) with lip-sync
//             (speech.ts), the line from tables/textdb as a subtitle, the speaker gestures
//   objects   frm_seton n, 0|1 (a cigarette, the hooligan's stream…)
// A `{ up … }` / `{ down … }` block is the character's idle program: the main part skips over it and the
// character runs it once the main part ends (end / event handlers). Everything that needs the player or
// the mission logic (detectors, dialogs, cars, fights, cut-scenes) stops that character's script, other
// commands are skipped.
import * as THREE from "three";
import type { CheckPoint } from "../formats/navigation.ts";
import { Character, loadClip, measureGait, type CharacterClip } from "./characters.ts";
import { TALK_ANIMS } from "./behaviours.ts";
import { mouthAt, type SpokenLine } from "./speech.ts";

export interface ScriptActorDef {
  name: string;
  ch: Character;
  script: string;
}

export interface ScriptActorEnv {
  points: CheckPoint[] | null;
  texts: Map<number, string>;
  /** show / hide a map object (frm_seton) */
  setFrameVisible: (name: string, visible: boolean) => void;
  /** say a line (speech.ts): recording + lip-sync; without it the line is only a subtitle */
  speak?: (ch: Character, id: number) => Promise<SpokenLine>;
}

interface Line {
  cmd: string;
  args: string[];
  /** everything after the command word */
  rest: string;
}

interface Program {
  lines: Line[];
  labels: Map<number, number>;
  /** index of a `{` → index of its `}` and back */
  blockEnd: Map<number, number>;
  blockStart: Map<number, number>;
}

/** commands that wait for the player or drive the mission – the character's script stops there */
const STOPS = /^(detector_|dialog_|camera_|player_|enemy_car|enemy_action|enemy_usecar|enemy_follow|enemy_lockstate|enemy_brainwash|enemy_forcescript|enemy_setstate|human_force|human_death|human_throwitem|getenemyaistate|getactorsdist|event_use_cb|rec|loaddifferences|change_mission|endofmission|car_|garage_|mission_|zatmyse|setcompass)/;

function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (const c of s) {
    if (c === '"') q = !q;
    else if (c === "," && !q) {
      out.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function parseProgram(text: string): Program {
  const lines: Line[] = [];
  const labels = new Map<number, number>();
  const blockEnd = new Map<number, number>();
  const blockStart = new Map<number, number>();
  const open: number[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const t = raw.replace(/\/\/.*$/, "").trim();
    if (!t) continue;
    const m = /^(\S+)\s*(.*)$/.exec(t)!;
    const cmd = m[1].toLowerCase();
    const line: Line = { cmd, args: splitArgs(m[2]), rest: m[2] };
    const i = lines.length;
    if (cmd === "label") labels.set(Number(m[2]), i);
    if (cmd === "{") open.push(i);
    if (cmd === "}" && open.length) {
      const s = open.pop()!;
      blockEnd.set(s, i);
      blockStart.set(i, s);
    }
    lines.push(line);
  }
  return { lines, labels, blockEnd, blockStart };
}

/** "BreathB1.i3d" → candidates for anims/<name>.5ds */
function animCandidates(name: string): string[] {
  const l = name.toLowerCase().replace(/\.i3d?$/, "").trim();
  const out = [l];
  let m = /^breath([a-e])1$/.exec(l);
  if (m) out.push(`breath01${m[1]}`, "breath01a");
  m = /^gesto_(\d)([a-z])$/.exec(l);
  if (m) out.push(`gesto_0${m[1]}${m[2]}`);
  return out;
}

const clipCache = new Map<string, Promise<CharacterClip | null>>();
const clipKey = (name: string) => name.toLowerCase().replace(/"/g, "").trim().replace(/\.i3d?$/, "").trim();
function loadScriptClip(name: string): Promise<CharacterClip | null> {
  const key = clipKey(name);
  let p = clipCache.get(key);
  if (!p) {
    p = (async () => {
      for (const n of animCandidates(key)) {
        const c = await loadClip(n);
        if (c) return c;
      }
      return null;
    })();
    clipCache.set(key, p);
  }
  return p;
}

type Action =
  | { kind: "move"; path: THREE.Vector3[]; seg: number; dist: number }
  | { kind: "look"; yaw: number }
  | { kind: "talk"; speaker: Actor; id: number; text: string; left: number; started: boolean; t: number; lip: Uint8Array | null };

interface Gait {
  clip: CharacterClip;
  speed: number;
  yawOffset: number;
}

const DEFAULT_WALK = { male: "walk1", female: "walk woman1" };

class Actor {
  readonly name: string;
  readonly ch: Character;
  private prog: Program;
  private pc = 0;
  private stack: number[] = [];
  private flt: number[] = [];
  private act: string[] = [];
  private frm: string[] = [];
  private waitUntil = 0;
  private waitActions = false;
  private idleBlock = -1;
  private inIdle = false;
  halted = false;
  /** what stopped the script (for the inspector / status) */
  stopReason = "";
  readonly queue: Action[] = [];
  private walkName: string;
  private gaits = new Map<string, Gait | null>();
  private walking = false;
  /** subtitle being said by this person */
  saying = "";
  private time = 0;

  constructor(def: ScriptActorDef) {
    this.name = def.name;
    this.ch = def.ch;
    this.prog = parseProgram(def.script);
    this.walkName = /zena|woman|girl/i.test(def.ch.tpl.name) ? DEFAULT_WALK.female : DEFAULT_WALK.male;
  }

  /** every animation the script can ask for, loaded up front */
  async preload() {
    const names = new Set<string>([DEFAULT_WALK.male, DEFAULT_WALK.female, "stuj", ...TALK_ANIMS]);
    for (const l of this.prog.lines) {
      if (/^(enemy_playanim|person_playanim|enemy_changeanim)$/.test(l.cmd)) for (const a of l.args) if (a.includes('"')) names.add(a);
    }
    await Promise.all([...names].map((n) => loadScriptClip(n)));
  }

  private gait(name: string, clip: CharacterClip | null): Gait | null {
    if (this.gaits.has(name)) return this.gaits.get(name)!;
    const g = clip ? measureGait(this.ch.tpl, clip.anim) : null;
    const res = clip && g ? { clip, speed: g.speed, yawOffset: g.forward > 0 ? 0 : Math.PI } : null;
    this.gaits.set(name, res);
    return res;
  }

  private num(s: string | undefined): number {
    if (s === undefined) return 0;
    return evalExpr(s, this.flt);
  }

  private jump(label: number) {
    const i = this.prog.labels.get(label);
    if (i === undefined) this.stop(`chybí label ${label}`);
    else this.pc = i + 1;
  }

  private stop(reason: string) {
    this.halted = true;
    this.stopReason = reason;
  }

  /** main part over → the idle block, if there is one */
  private finish(reason: string) {
    if (this.idleBlock >= 0 && !this.inIdle) {
      this.inIdle = true;
      this.pc = this.idleBlock;
    } else this.stop(reason);
  }

  private actorNamed(idx: string | undefined, all: Map<string, Actor>): Actor | null {
    if (idx === undefined) return this;
    const n = this.act[Number(idx)];
    if (n === undefined || n.toLowerCase() === this.name.toLowerCase()) return this;
    return all.get(n.toLowerCase()) ?? null;
  }

  /** run the script until it waits */
  step(env: ScriptActorEnv, all: Map<string, Actor>) {
    let budget = 200;
    while (!this.halted) {
      if (this.time < this.waitUntil) return;
      if (this.waitActions) {
        if (this.queue.length) return;
        this.waitActions = false;
      }
      if (--budget <= 0) {
        // a busy loop without waits (polling something we do not have) – try again later
        this.waitUntil = this.time + 0.5;
        return;
      }
      const at = this.pc;
      const l = this.prog.lines[this.pc++];
      if (!l) {
        this.finish("konec skriptu");
        continue;
      }
      this.exec(l, at, env, all);
    }
  }

  private exec(l: Line, at: number, env: ScriptActorEnv, all: Map<string, Actor>) {
    const a = l.args;
    switch (l.cmd) {
      case "{": {
        // idle program: remembered, skipped by the main part
        const end = this.prog.blockEnd.get(at);
        if (this.idleBlock < 0) this.idleBlock = at + 1;
        if (!this.inIdle && end !== undefined) this.pc = end + 1;
        return;
      }
      case "}": {
        const s = this.prog.blockStart.get(at);
        if (s !== undefined) this.pc = s + 1; // the idle program loops
        return;
      }
      case "end":
      case "event":
        this.finish(l.cmd === "end" ? "end" : "konec hlavní části");
        return;
      case "label":
      case "dim_flt":
      case "dim_act":
      case "dim_frm":
      case "commandblock":
        return;
      case "findactor":
        this.act[Number(a[0])] = (a[1] ?? "").replace(/"/g, "");
        return;
      case "findframe":
        this.frm[Number(a[0])] = (a[1] ?? "").replace(/"/g, "");
        return;
      case "goto":
        this.jump(Number(a[0]));
        return;
      case "gosub":
        this.stack.push(this.pc);
        this.jump(Number(a[0]));
        return;
      case "return":
        if (this.stack.length) this.pc = this.stack.pop()!;
        else this.finish("return");
        return;
      case "let": {
        const m = /^flt\[(\d+)\]\s*=\s*(.+)$/i.exec(l.rest.trim());
        if (m) this.flt[Number(m[1])] = this.num(m[2]);
        return;
      }
      case "rnd":
        this.flt[Number(a[0])] = Math.floor(Math.random() * Math.max(1, this.num(a[1])));
        return;
      case "if": {
        const m = /^(.+?)(<=|>=|!=|<>|==|=|<|>)(.+)$/.exec(a[0] ?? "");
        if (!m) return;
        const x = this.num(m[1]);
        const y = this.num(m[3]);
        const ok = { "<=": x <= y, ">=": x >= y, "!=": x !== y, "<>": x !== y, "==": x === y, "=": x === y, "<": x < y, ">": x > y }[m[2]];
        const target = Number(ok ? a[1] : a[2]);
        if (target !== -1 && !Number.isNaN(target)) this.jump(target);
        return;
      }
      case "iffltinrange": {
        const v = this.flt[Number(a[0])] ?? 0;
        if (v >= this.num(a[1]) && v <= this.num(a[2])) {
          if (/^skip$/i.test(a[3] ?? "")) this.pc++;
          else this.jump(Number(a[3]));
        }
        return;
      }
      case "wait":
        this.waitUntil = this.time + Math.max(0, this.num(a[0])) / 1000;
        return;
      case "enemy_wait":
        this.waitActions = true;
        return;
      case "enemy_playanim":
      case "person_playanim": {
        const who = l.cmd === "person_playanim" ? this.actorNamed(a[0], all) : this;
        const name = (l.cmd === "person_playanim" ? a[1] : a[0])?.replace(/"/g, "");
        if (!who || !name) return;
        const once = l.cmd === "person_playanim" || a[1] !== undefined;
        const clip = clipNow.get(clipKey(name));
        if (clip) {
          who.walking = false;
          if (once) who.ch.playOnce(clip, 1, 0.25);
          else who.ch.play(clip, 0);
        }
        if (l.cmd === "enemy_playanim" && a[1] !== undefined) {
          // the length is wanted right away: the clips were preloaded
          const len = clipLength.get(clipKey(name)) ?? 2000;
          this.flt[Number(a[1])] = len;
        }
        return;
      }
      case "enemy_stopanim":
      case "person_stopanim":
        this.idle();
        return;
      case "enemy_changeanim": {
        const [from, to] = a.map(clipKey);
        if (to && /walk/.test(from ?? "")) this.walkName = to;
        return;
      }
      case "enemy_move": {
        const path = this.pathTo(Number(a[0]), env.points);
        if (path) this.queue.push({ kind: "move", path, seg: 0, dist: 0 });
        return;
      }
      case "enemy_lookto": {
        const p = pointById(env.points, Number(a[0]));
        if (p) this.queue.push({ kind: "look", yaw: Math.atan2(p.position[0] - this.ch.root.position.x, p.position[2] - this.ch.root.position.z) });
        return;
      }
      case "enemy_talk":
      case "human_talk": {
        const speaker = l.cmd === "human_talk" || a.length > 1 ? this.actorNamed(a[0], all) : this;
        const id = Number(l.cmd === "human_talk" || a.length > 1 ? a[1] : a[0]);
        const text = env.texts.get(id) ?? "";
        const left = Math.max(1.8, 0.8 + text.length * 0.065);
        this.queue.push({ kind: "talk", speaker: speaker ?? this, id, text, left, started: false, t: 0, lip: null });
        return;
      }
      case "frm_seton": {
        const n = this.frm[Number(a[0])];
        if (n) env.setFrameVisible(n, this.num(a[1]) !== 0);
        return;
      }
    }
    if (STOPS.test(l.cmd)) this.stop(l.cmd);
    // anything else (particles, weapons, AI flags…) is skipped
  }

  private pathTo(id: number, points: CheckPoint[] | null): THREE.Vector3[] | null {
    const target = points ? points.findIndex((p) => p.id === id) : -1;
    if (!points || target < 0) return null;
    const pos = this.ch.root.position;
    const start = nearestPoint(points, pos);
    const nodes = start < 0 ? [target] : shortestPath(points, start, target) ?? [target];
    const path = [pos.clone(), ...nodes.map((i) => new THREE.Vector3(...points[i].position))];
    // the nearest walkway point may lie behind the person
    if (path.length > 2 && path[0].distanceTo(path[2]) < path[1].distanceTo(path[2])) path.splice(1, 1);
    return path;
  }

  update(dt: number, env: ScriptActorEnv, all: Map<string, Actor>) {
    if (this.ch.dead) return; // shot: the script ends here
    this.time += dt;
    this.step(env, all);
    const act = this.queue[0];
    if (act) this.perform(act, dt, env);
    // the mixer itself is advanced by main (with the other scene people)
  }

  private perform(act: Action, dt: number, env: ScriptActorEnv) {
    const root = this.ch.root;
    if (act.kind === "look") {
      if (this.walking) this.idle();
      if (turnTowards(root, act.yaw, dt * 4)) this.queue.shift();
      return;
    }
    if (act.kind === "talk") {
      if (!act.started) {
        act.started = true;
        act.speaker.saying = act.text;
        // the recording decides how long the line lasts (+ a short pause); lip-sync follows it
        void env.speak?.(act.speaker.ch, act.id).then((line) => {
          act.lip = line.lip;
          if (line.duration !== null) act.left = line.duration + 0.4 - act.t;
        });
        // gestures while speaking (not while walking)
        if (!act.speaker.walking && !act.speaker.queue.some((q) => q.kind === "move")) {
          const c = clipNow.get(TALK_ANIMS[Math.floor(Math.random() * TALK_ANIMS.length)]);
          if (c) act.speaker.ch.playOnce(c, 1, 0.3);
        }
      }
      act.t += dt;
      act.left -= dt;
      act.speaker.ch.setMouth(mouthAt(act.lip, act.t));
      if (act.left <= 0) {
        act.speaker.saying = "";
        act.speaker.ch.setMouth(0);
        this.queue.shift();
      }
      return;
    }
    // walking along the path
    const g = this.gait(this.walkName, clipNow.get(this.walkName) ?? null) ?? this.gait(DEFAULT_WALK.male, clipNow.get(DEFAULT_WALK.male) ?? null);
    if (!g) {
      root.position.copy(act.path[act.path.length - 1]);
      this.queue.shift();
      return;
    }
    if (!this.walking) {
      this.walking = true;
      this.ch.play(g.clip, 0);
    }
    act.dist += g.speed * dt;
    while (act.seg < act.path.length - 1) {
      const a = act.path[act.seg];
      const b = act.path[act.seg + 1];
      const len = Math.hypot(b.x - a.x, b.z - a.z);
      if (act.dist < len) {
        const t = act.dist / len;
        root.position.lerpVectors(a, b, t);
        turnTowards(root, Math.atan2(b.x - a.x, b.z - a.z) + g.yawOffset, dt * 5);
        return;
      }
      act.dist -= len;
      act.seg++;
    }
    root.position.copy(act.path[act.path.length - 1]);
    this.queue.shift();
    if (!this.queue.some((q) => q.kind === "move")) this.idle();
  }

  private idle() {
    this.walking = false;
    const c = clipNow.get("stuj");
    if (c) this.ch.play(c, Math.random());
  }
}

/** clips already loaded (sync lookup for the walking and the lengths) */
const clipNow = new Map<string, CharacterClip>();
const clipLength = new Map<string, number>();

function turnTowards(root: THREE.Object3D, yaw: number, maxStep: number): boolean {
  let d = yaw - root.rotation.y;
  d = Math.atan2(Math.sin(d), Math.cos(d));
  if (Math.abs(d) <= maxStep) {
    root.rotation.set(0, yaw, 0);
    return true;
  }
  root.rotation.set(0, root.rotation.y + Math.sign(d) * maxStep, 0);
  return false;
}

function pointById(points: CheckPoint[] | null, id: number): CheckPoint | null {
  return points?.find((p) => p.id === id) ?? null;
}

/** walkway points (not tram rails) */
const walkable = (p: CheckPoint | undefined) => !!p && (p.type & 0xff) !== 4 && (p.type & 0xff) !== 8;

function nearestPoint(points: CheckPoint[], pos: THREE.Vector3): number {
  let best = -1;
  let bd = Infinity;
  points.forEach((p, i) => {
    if (!walkable(p) || Math.abs(p.position[1] - pos.y) > 4) return;
    const d = Math.hypot(p.position[0] - pos.x, p.position[2] - pos.z);
    if (d < bd) {
      bd = d;
      best = i;
    }
  });
  return best;
}

/** Dijkstra over check.bin links (walkways and the scripts' points), node indices start → target */
function shortestPath(points: CheckPoint[], start: number, target: number): number[] | null {
  const dist = new Float64Array(points.length).fill(Infinity);
  const prev = new Int32Array(points.length).fill(-1);
  const done = new Uint8Array(points.length);
  dist[start] = 0;
  const open = [start];
  while (open.length) {
    let k = 0;
    for (let i = 1; i < open.length; i++) if (dist[open[i]] < dist[open[k]]) k = i;
    const u = open[k];
    open[k] = open[open.length - 1];
    open.pop();
    if (done[u]) continue;
    done[u] = 1;
    if (u === target) break;
    const pu = points[u].position;
    for (const l of points[u].links) {
      const v = l.target;
      const pv = points[v];
      if (!walkable(pv) || done[v]) continue;
      const nd = dist[u] + Math.hypot(pv.position[0] - pu[0], pv.position[2] - pu[2]);
      if (nd < dist[v]) {
        dist[v] = nd;
        prev[v] = u;
        open.push(v);
      }
    }
  }
  if (!done[target]) return null;
  const path: number[] = [];
  for (let v = target; v !== -1; v = prev[v]) path.unshift(v);
  return path;
}

/** + - * / ( ), numbers and flt[n] */
export function evalExpr(s: string, flt: number[]): number {
  const toks = s.match(/flt\[\d+\]|\d+(?:\.\d+)?|[-+*/()]/gi) ?? [];
  let i = 0;
  const atom = (): number => {
    const t = toks[i++];
    if (t === undefined) return 0;
    if (t === "(") {
      const v = sum();
      i++; // ")"
      return v;
    }
    if (t === "-") return -atom();
    const m = /^flt\[(\d+)\]$/i.exec(t);
    if (m) return flt[Number(m[1])] ?? 0;
    return Number(t) || 0;
  };
  const prod = (): number => {
    let v = atom();
    while (toks[i] === "*" || toks[i] === "/") {
      const op = toks[i++];
      const r = atom();
      v = op === "*" ? v * r : r ? v / r : 0;
    }
    return v;
  };
  const sum = (): number => {
    let v = prod();
    while (toks[i] === "+" || toks[i] === "-") {
      const op = toks[i++];
      const r = prod();
      v = op === "+" ? v + r : v - r;
    }
    return v;
  };
  return sum();
}

/** all scripted characters of a mission */
export class ScriptActors {
  private actors: Actor[] = [];
  private byName = new Map<string, Actor>();
  private env: ScriptActorEnv;
  private ready = false;

  constructor(defs: ScriptActorDef[], env: ScriptActorEnv) {
    this.env = env;
    for (const d of defs) {
      const a = new Actor(d);
      this.actors.push(a);
      this.byName.set(d.name.toLowerCase(), a);
    }
  }

  get count() {
    return this.actors.length;
  }

  /** characters whose script still runs */
  get running() {
    return this.actors.filter((a) => !a.halted).length;
  }

  async start() {
    await Promise.all(this.actors.map((a) => a.preload()));
    // sync access for walking and lengths
    for (const [k, p] of clipCache) {
      const c = await p;
      if (!c) continue;
      clipNow.set(k, c);
      clipLength.set(k, c.clip.duration * 1000);
    }
    this.ready = true;
  }

  update(dt: number) {
    if (!this.ready) return;
    dt = Math.min(dt, 0.1);
    for (const a of this.actors) a.update(dt, this.env, this.byName);
  }

  /** the line said nearest to the camera (mission space), within 30 m */
  subtitle(cam: THREE.Vector3): string {
    let best = "";
    let bd = 30;
    for (const a of this.actors) {
      if (!a.saying) continue;
      const d = a.ch.root.position.distanceTo(cam);
      if (d < bd) {
        bd = d;
        best = a.saying;
      }
    }
    return best;
  }
}
