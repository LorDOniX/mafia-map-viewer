// Plays a mission cut-scene (records/*.rep + diff/*.chg, see formats/cutscene.ts) over the loaded map:
// the .chg creates the actors (people, cars, props, sound sources), the .rep moves them, animates the
// people with their .5ds animations, flies the camera along its Hermite splines (eye + target, roll, fov,
// hard cuts) and starts / stops the sounds; the dialogue section of the .rep says who speaks which line when:
// voice sounds/NNNNNNNN.wav, subtitle from tables/textdb_cz.def, lip-sync of the speaker (speech.ts).
import * as THREE from "three";
import { parseChg, parseRep, type CamKey, type ChgObject, type Quat, type Recording, type RepActor, type RepKey } from "../formats/cutscene.ts";
import { FrameType } from "../formats/fourds.ts";
import { trackAt, type RootTrack } from "../formats/tck.ts";
import { fetchGameFile, frameLocalMatrix, loadModel, type ModelTemplate } from "./assets.ts";
import { Character, loadClip, loadRootTrack, type CharacterClip } from "./characters.ts";
import type { LoadedMission } from "./mission.ts";
import { LIP_FPS, loadLine, loadLip, mouthAt } from "./speech.ts";

const nodeName = (n: string) => THREE.PropertyBinding.sanitizeNodeName(n.toLowerCase());

/** stored w x y z (conjugated, like 4DS frames) → three.js */
function toQuat(q: Quat | null, out = new THREE.Quaternion()): THREE.Quaternion {
  if (!q) return out.identity();
  return out.set(-q[1], -q[2], -q[3], q[0]).normalize();
}

interface Shot {
  start: number;
  end: number;
  keys: CamKey[];
}

/** camera keys → shots (type 8 starts a shot, 2 = cut, 4 = closing key of the shot before the cut) */
function shots(keys: CamKey[]): Shot[] {
  const out: Shot[] = [];
  let cur: Shot | null = null;
  let closing: Shot | null = null;
  const add = (s: Shot, k: CamKey) => {
    const last = s.keys[s.keys.length - 1];
    if (last && last.t === k.t) s.keys[s.keys.length - 1] = k;
    else s.keys.push(k);
  };
  for (const k of keys) {
    if (k.type === 8 || (k.type === 1 && !cur)) {
      cur = { start: k.t, end: Infinity, keys: [k] };
      out.push(cur);
    } else if (k.type === 1 && cur) add(cur, k);
    else if (k.type === 2 && cur) {
      cur.end = k.t;
      closing = cur;
      cur = null;
    } else if (k.type === 4 && closing) add(closing, k);
  }
  for (const s of out) s.keys.sort((a, b) => a.t - b.t);
  return out.sort((a, b) => a.start - b.start);
}

function shotAt(list: Shot[], t: number): Shot | null {
  let best: Shot | null = null;
  for (const s of list) if (s.start <= t) best = s;
  return best;
}

/** Hermite spline position + linear roll / fov inside one shot */
function sample(s: Shot, t: number, out: THREE.Vector3): { roll: number; fov: number } {
  const k = s.keys;
  if (t <= k[0].t || k.length === 1) {
    out.set(...k[0].pos);
    return k[0];
  }
  let i = 0;
  while (i < k.length - 2 && k[i + 1].t < t) i++;
  const a = k[i], b = k[i + 1];
  if (t >= b.t) {
    out.set(...b.pos);
    return b;
  }
  const u = (t - a.t) / Math.max(1, b.t - a.t);
  const u2 = u * u, u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
  out.set(
    h00 * a.pos[0] + h10 * a.tout[0] + h01 * b.pos[0] + h11 * b.tin[0],
    h00 * a.pos[1] + h10 * a.tout[1] + h01 * b.pos[1] + h11 * b.tin[1],
    h00 * a.pos[2] + h10 * a.tout[2] + h01 * b.pos[2] + h11 * b.tin[2],
  );
  return { roll: a.roll + (b.roll - a.roll) * u, fov: a.fov + (b.fov - a.fov) * u };
}

/** a 4DS model as a frame hierarchy (so single frames like doors can move) */
function rigidModel(tpl: ModelTemplate): { root: THREE.Group; nodes: Map<string, THREE.Object3D> } {
  const root = new THREE.Group();
  root.name = tpl.name;
  const byIndex = new Map<number, THREE.Object3D>();
  const nodes = new Map<string, THREE.Object3D>();
  for (const f of tpl.raw.frames) {
    const o = new THREE.Object3D();
    o.name = f.name;
    frameLocalMatrix(f).decompose(o.position, o.quaternion, o.scale);
    byIndex.set(f.index, o);
    nodes.set(f.name.toLowerCase(), o);
    (f.parentId > 0 ? (byIndex.get(f.parentId) ?? root) : root).add(o);
  }
  for (const part of tpl.parts) {
    if (part.billboardAxis !== undefined) continue;
    const lod = part.lods[0];
    const node = byIndex.get(part.frame.index);
    if (!lod || !node || part.frame.type === FrameType.Sector) continue;
    if (/wcol/i.test(part.name)) continue;
    node.add(new THREE.Mesh(lod.geometry, lod.materials.length === 1 ? lod.materials[0] : lod.materials));
  }
  return { root, nodes };
}

interface Actor {
  rep: RepActor;
  node: THREE.Object3D;
  character: Character | null;
  clips: Map<number, CharacterClip>;
  action: THREE.AnimationAction | null;
  /** start of the animation run at each key (ms) */
  animStart: number[];
  /** index of the key that started the animation run each key belongs to */
  runKey: number[];
  /** root-motion tracks (.tck) of the animations that have one */
  tracks: Map<number, RootTrack>;
}

interface SceneObj {
  chg: ChgObject | null;
  root: THREE.Object3D;
  nodes: Map<string, THREE.Object3D>;
  character: Character | null;
}

export interface CutsceneOptions {
  audio: AudioContext | null;
  destination: AudioNode | null;
  subtitles: Map<number, string>;
  /** hide / show the map's own objects the cut-scene replaces */
  hide: (names: Set<string>, hidden: boolean) => void;
}

export class Cutscene {
  readonly group = new THREE.Group();
  readonly name: string;
  rec!: Recording;
  /** ms */
  time = 0;
  paused = false;
  missing: string[] = [];
  private eyeShots: Shot[] = [];
  private targetShots: Shot[] = [];
  private readonly objects = new Map<string, SceneObj>();
  private readonly actors: Actor[] = [];
  private readonly soundFiles = new Map<string, string>();
  private readonly buffers = new Map<string, AudioBuffer>();
  private readonly playing = new Map<string, { src: AudioBufferSourceNode; until: number }>();
  private nextSound = 0;
  /** dialogue + narration, sorted by time */
  private lines: { t: number; id: number; character: Character | null; buffer: AudioBuffer | null; lip: Uint8Array | null; length: number | null }[] = [];
  private nextLine = 0;
  private readonly hidden = new Set<string>();
  private subtitle = "";
  private subtitleUntil = 0;
  private readonly mission: LoadedMission;
  private readonly opts: CutsceneOptions;
  private readonly repFile: string;
  private readonly chgFile: string | null;

  constructor(mission: LoadedMission, rep: string, chg: string | null, opts: CutsceneOptions) {
    this.mission = mission;
    this.repFile = rep;
    this.chgFile = chg;
    this.opts = opts;
    this.name = rep.replace(/\.rep$/i, "");
    this.group.name = `cutscéna ${this.name}`;
  }

  get duration() {
    return this.rec?.duration ?? 0;
  }
  get ended() {
    return this.time >= this.duration;
  }
  get currentSubtitle() {
    return this.time < this.subtitleUntil ? this.subtitle : "";
  }

  /** load everything; throws when the recording is missing */
  async init(progress?: (s: string) => void): Promise<void> {
    const repBuf = await fetchGameFile(`records/${this.repFile.toLowerCase()}`);
    if (!repBuf) throw new Error(`records/${this.repFile} chybí (spusť npm run data)`);
    this.rec = parseRep(repBuf);
    this.eyeShots = shots(this.rec.eye);
    this.targetShots = shots(this.rec.target);
    const chgBuf = this.chgFile ? await fetchGameFile(`diff/${this.chgFile.toLowerCase()}`) : null;
    const chg = chgBuf ? parseChg(chgBuf) : [];
    this.mission.root.add(this.group);

    // objects created by the .chg
    progress?.("modely");
    await Promise.all(
      chg.map(async (c) => {
        if (c.type === 4) {
          if (c.file) this.soundFiles.set(c.name.toLowerCase(), c.file.toLowerCase());
          return;
        }
        let obj: SceneObj;
        if (c.type === 9 && c.file) {
          const tpl = await loadModel(`models/${c.file.replace(/\.i3d$/i, ".4ds").toLowerCase()}`);
          if (!tpl) {
            this.missing.push(c.file);
            return;
          }
          obj = this.instantiate(tpl, c);
        } else obj = { chg: c, root: new THREE.Group(), nodes: new Map(), character: null };
        obj.root.name = c.name;
        this.objects.set(c.name.toLowerCase(), obj);
      }),
    );
    // parents + placement
    for (const obj of this.objects.values()) {
      const c = obj.chg!;
      obj.root.position.set(...c.pos);
      toQuat(c.quat, obj.root.quaternion);
      obj.root.scale.set(...c.scale);
      (this.resolve(c.parent) ?? this.group).add(obj.root);
    }
    // the map's own objects these replace (FMVtaxi → taxi)
    for (const name of this.objects.keys()) if (name.startsWith("fmv")) this.hidden.add(name.slice(3));

    // actors
    progress?.("animace");
    for (const a of this.rec.actors) {
      if (!a.keys.some((k) => k.pos)) continue;
      let node = this.resolve(a.name);
      if (!node) node = await this.fromMap(a.name);
      if (!node) {
        this.missing.push(a.name);
        continue;
      }
      const base = this.objects.get(a.name.split(".")[0].toLowerCase());
      const character = a.name.includes(".") ? null : (base?.character ?? null);
      const actor: Actor = { rep: a, node, character, clips: new Map(), action: null, animStart: [], runKey: [], tracks: new Map() };
      if (character) {
        const used = [...new Set(a.keys.map((k) => k.anim).filter((i) => i >= 0 && this.rec.anims[i]))];
        await Promise.all(
          used.map(async (i) => {
            const [clip, track] = await Promise.all([loadCutsceneClip(this.rec.anims[i]), loadTrack(this.rec.anims[i])]);
            if (track) actor.tracks.set(i, track);
            if (clip) actor.clips.set(i, clip);
            else {
              this.missing.push(`${this.rec.anims[i]}.5ds`);
              const stand = await loadClip("stuj"); // better than a T-pose
              if (stand) actor.clips.set(i, stand);
            }
          }),
        );
        let start = 0;
        let run = 0;
        a.keys.forEach((k, i) => {
          const prev = i > 0 ? a.keys[i - 1] : null;
          if (!prev || prev.anim !== k.anim) {
            start = k.t;
            run = i;
          }
          actor.animStart.push(start);
          actor.runKey.push(run);
        });
      }
      this.actors.push(actor);
    }
    this.opts.hide(this.hidden, true);

    // sounds
    progress?.("zvuky");
    const ctx = this.opts.audio;
    if (ctx) {
      const files = new Set(this.rec.sounds.map((s) => this.soundFile(s.name)).filter((f): f is string => !!f));
      await Promise.all(
        [...files].map(async (f) => {
          const data = await fetchGameFile(`sounds/${f}`);
          if (!data) {
            this.missing.push(f);
            return;
          }
          try {
            this.buffers.set(f, await ctx.decodeAudioData(data));
          } catch {
            this.missing.push(f);
          }
        }),
      );
    }
    // dialogue: voice (A0) + lip-sync (AA) of the speaking actor, narration without a speaker
    progress?.("dialogy");
    const speaker = (name: string | null): Character | null => {
      if (!name) return null;
      const n = name.toLowerCase();
      return this.actors.find((a) => a.rep.name.toLowerCase() === n)?.character ?? this.objects.get(n)?.character ?? null;
    };
    const entries = [
      ...this.rec.dialogue.map((d) => ({ t: d.t, id: d.id, speaker: d.speaker, length: null as number | null })),
      ...this.rec.narration.map((n) => ({ t: n.t, id: n.id, speaker: null, length: n.duration as number | null })),
    ];
    this.lines = await Promise.all(
      entries.map(async (e) => {
        const [buffer, lip] = await Promise.all([ctx ? loadLine(ctx, e.id) : Promise.resolve(null), loadLip(e.id)]);
        const length = buffer ? buffer.duration * 1000 : lip ? (lip.length / LIP_FPS) * 1000 : e.length;
        return { t: e.t, id: e.id, character: speaker(e.speaker), buffer, lip, length };
      }),
    );
    this.lines.sort((a, b) => a.t - b.t);
    this.apply();
  }

  /** "FMVtaxi" → object root, "FMVtaxi.DOOR0" / "FMVEnemy09K.r_hand" → frame / bone of it */
  private resolve(path: string): THREE.Object3D | null {
    if (!path) return null;
    const dot = path.indexOf(".");
    const obj = this.objects.get((dot < 0 ? path : path.slice(0, dot)).toLowerCase());
    if (!obj) return null;
    if (dot < 0) return obj.root;
    const frame = path.slice(dot + 1).toLowerCase();
    return obj.nodes.get(frame) ?? obj.root.getObjectByName(nodeName(frame)) ?? null;
  }

  private instantiate(tpl: ModelTemplate, c: ChgObject | null): SceneObj {
    if (tpl.skin) {
      const ch = new Character(tpl);
      const nodes = new Map<string, THREE.Object3D>();
      ch.root.traverse((o) => nodes.set(o.name, o));
      return { chg: c, root: ch.root, nodes, character: ch };
    }
    const { root, nodes } = rigidModel(tpl);
    return { chg: c, root, nodes, character: null };
  }

  /** actors that are the map's own scene2 objects: a movable copy replaces the batched original */
  private async fromMap(path: string): Promise<THREE.Object3D | null> {
    const dot = path.indexOf(".");
    const name = (dot < 0 ? path : path.slice(0, dot)).toLowerCase();
    if (!this.objects.has(name)) {
      const o = this.mission.scene2.objects.find((x) => x.name.toLowerCase() === name);
      const m = o && this.mission.objectMatrices.get(o.name);
      if (!o?.model || !m) return null;
      const tpl = await loadModel(`models/${o.model.toLowerCase()}`);
      if (!tpl) return null;
      const obj = this.instantiate(tpl, null);
      // keys are relative to the object's parent; the map stores the world matrix → use the scene root
      m.decompose(obj.root.position, obj.root.quaternion, obj.root.scale);
      this.group.add(obj.root);
      this.objects.set(name, obj);
      this.hidden.add(name);
    }
    return this.resolve(path);
  }

  private soundFile(name: string): string | null {
    const n = name.toLowerCase();
    return this.soundFiles.get(n) ?? (n.startsWith("fmv ") ? `${n.slice(4)}.wav` : null);
  }

  /** ms since the start; false when finished */
  update(dt: number): boolean {
    if (!this.paused) {
      const before = this.time;
      this.time = Math.min(this.duration, this.time + dt * 1000);
      this.sounds(before, this.time);
      this.dialogue(before, this.time);
    }
    this.apply();
    this.lipSync();
    return !this.ended;
  }

  /** start over */
  restart() {
    this.stopSounds();
    this.time = 0;
    this.nextSound = 0;
    this.nextLine = 0;
    this.subtitleUntil = 0;
    for (const l of this.lines) l.character?.setMouth(0);
  }

  setPaused(p: boolean) {
    this.paused = p;
    const ctx = this.opts.audio;
    if (!ctx) return;
    if (p) void ctx.suspend();
    else void ctx.resume();
  }

  private sounds(from: number, to: number) {
    const list = this.rec.sounds;
    while (this.nextSound < list.length && list[this.nextSound].t <= to) {
      const e = list[this.nextSound++];
      if (e.t < from - 1) continue;
      const key = e.name.toLowerCase();
      if (e.stop) {
        const p = this.playing.get(key);
        if (p) {
          try {
            p.src.stop();
          } catch {
            /* already ended */
          }
          this.playing.delete(key);
        }
        continue;
      }
      const file = this.soundFile(e.name);
      const buf = file ? this.buffers.get(file) : undefined;
      const ctx = this.opts.audio;
      if (buf && ctx && this.opts.destination) {
        this.playing.get(key)?.src.stop();
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(this.opts.destination);
        src.start();
        this.playing.set(key, { src, until: e.t + buf.duration * 1000 });
      }
      // dialogue: sounds/02010010.wav → text 2010010
      const id = file && /^(\d{6,9})\.wav$/.exec(file);
      if (id) {
        const text = this.opts.subtitles.get(Number(id[1]));
        if (text) {
          this.subtitle = text;
          this.subtitleUntil = e.t + (buf ? buf.duration * 1000 : 3000);
        }
      }
    }
  }

  /** lines of the recording's dialogue section (+ narration) whose time has come: voice, subtitle, lips */
  private dialogue(from: number, to: number) {
    const ctx = this.opts.audio;
    while (this.nextLine < this.lines.length && this.lines[this.nextLine].t <= to) {
      const l = this.lines[this.nextLine++];
      if (l.t < from - 1) continue;
      if (l.buffer && ctx && this.opts.destination) {
        const src = ctx.createBufferSource();
        src.buffer = l.buffer;
        src.connect(this.opts.destination);
        src.start();
        this.playing.set(`line:${l.id}:${l.t}`, { src, until: l.t + l.buffer.duration * 1000 });
      }
      const text = this.opts.subtitles.get(l.id);
      if (text) {
        this.subtitle = text;
        this.subtitleUntil = l.t + (l.length ?? 3000);
      }
    }
  }

  /** open / close the mouths of the speaking actors */
  private lipSync() {
    for (const l of this.lines) {
      if (!l.character || !l.lip) continue;
      const dt = (this.time - l.t) / 1000;
      if (dt < 0 || dt > l.lip.length / LIP_FPS + 0.1) continue;
      l.character.setMouth(mouthAt(l.lip, dt));
    }
  }

  private stopSounds() {
    for (const p of this.playing.values())
      try {
        p.src.stop();
      } catch {
        /* never started */
      }
    this.playing.clear();
  }

  private apply() {
    const t = this.time;
    for (const a of this.actors) this.pose(a, t);
  }

  private pose(a: Actor, t: number) {
    const keys = a.rep.keys;
    // last key with a transform at or before t (people jump between keys – the animation carries the motion)
    let i0 = -1;
    for (let i = 0; i < keys.length; i++) if (keys[i].t <= t && keys[i].pos) i0 = i;
    if (i0 < 0) i0 = keys.findIndex((k) => k.pos);
    if (i0 < 0) return;
    const k0 = keys[i0];
    let k1: RepKey | null = null;
    for (let i = i0 + 1; i < keys.length; i++)
      if (keys[i].pos) {
        k1 = keys[i];
        break;
      }
    const n = a.node;
    if (!a.character && k1 && t > k0.t && k1.t > k0.t) {
      const u = Math.min(1, (t - k0.t) / (k1.t - k0.t));
      n.position.set(...k0.pos!).lerp(_v.set(...k1.pos!), u);
      toQuat(k0.quat, n.quaternion).slerp(toQuat(k1.quat, _q), u);
    } else {
      n.position.set(...k0.pos!);
      toQuat(k0.quat, n.quaternion);
    }
    if (!a.character) return;
    // animation: index from the key, frame stored with the key or counted from the start of the run
    let anim = -1;
    let ai = i0;
    for (let i = i0; i >= 0; i--)
      if (keys[i].anim >= 0) {
        anim = keys[i].anim;
        ai = i;
        break;
      }
    const clip = a.clips.get(anim);
    if (!clip) return;
    const ka = keys[ai];
    const frame = ka.frame >= 0 && ka.t <= t ? ka.frame + (t - ka.t) / 40 : (t - (a.animStart[ai] ?? ka.t)) / 40;
    const action = a.character.mixer.clipAction(clip.clip);
    if (a.action !== action) {
      a.character.mixer.stopAllAction();
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = true;
      action.play();
      a.action = action;
    }
    action.time = Math.max(0, Math.min(clip.clip.duration, frame / 25));
    action.paused = false;
    a.character.mixer.update(0);

    // root motion: the key that started this animation run holds where the animation's frame 0 stands (even
    // when the key starts it mid-animation); the .tck says how far the
    // person has walked and turned since, in its own space
    const track = a.tracks.get(anim);
    const rk = keys[a.runKey[ai] ?? ai];
    if (!track || !rk?.pos) return;
    const m = trackAt(track, Math.max(0, frame) * 40, _r);
    toQuat(rk.quat, _q);
    n.position.set(...rk.pos).add(_v.set(m.x, m.y, m.z).applyQuaternion(_q));
    n.quaternion.copy(_q).multiply(_q2.setFromAxisAngle(_up, m.yaw));
  }

  /** camera at the current time (mission → world: z mirrored) */
  applyCamera(camera: THREE.PerspectiveCamera) {
    const t = this.time;
    const es = shotAt(this.eyeShots, t);
    const ts = shotAt(this.targetShots, t);
    if (!es) return;
    const e = sample(es, t, _eye);
    if (ts) sample(ts, t, _target);
    else _target.copy(_eye).add(_v.set(0, 0, 1));
    _eye.z = -_eye.z;
    _target.z = -_target.z;
    camera.position.copy(_eye);
    camera.up.set(0, 1, 0);
    camera.lookAt(_target);
    if (e.roll) camera.rotateZ(-e.roll);
    const fov = e.fov > 0.05 && e.fov < 3 ? THREE.MathUtils.radToDeg(e.fov) : 50;
    if (Math.abs(camera.fov - fov) > 0.01) {
      camera.fov = fov;
      camera.updateProjectionMatrix();
    }
  }

  dispose() {
    this.stopSounds();
    if (this.paused) void this.opts.audio?.resume();
    this.opts.hide(this.hidden, false);
    for (const o of this.objects.values()) o.character?.dispose();
    this.group.removeFromParent();
  }
}

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _r = { x: 0, y: 0, z: 0, yaw: 0 };
const _eye = new THREE.Vector3();
const _target = new THREE.Vector3();

/** names a few recordings use for animations the game ships under another name */
const ALIASES: Record<string, string> = {
  breatha1: "breath01a",
  breath1: "breath01a",
  "klarinet a": "kapela klarinet a",
  gesto_1a: "gesto_01a",
  gesto_1b: "gesto_01b",
  "mise04e sam skrz dvere": "mise04e sam skrz dvere2",
};

const animNames = (name: string) => {
  const l = name.toLowerCase();
  return [...new Set([l, l.replace(/\s+f$/, ""), l.replace(/[\]\s]+$/, ""), l.replace(/\.i$/, ""), ALIASES[l]].filter((n): n is string => !!n))];
};

/**
 * A recording's animation by name, with fallbacks: "X f" → "X", stray "]" / ".i" → trimmed, a few
 * aliases, and the standing pose for names the game does not ship at all.
 */
async function loadCutsceneClip(name: string): Promise<CharacterClip | null> {
  for (const n of animNames(name)) {
    const clip = await loadClip(n);
    if (clip) return clip;
  }
  return null;
}

/** the animation's root-motion track (anims/X.tck; "X f" uses X's), null when it has none */
async function loadTrack(name: string): Promise<RootTrack | null> {
  for (const n of animNames(name)) {
    const t = await loadRootTrack(n);
    if (t) return t;
  }
  return null;
}
