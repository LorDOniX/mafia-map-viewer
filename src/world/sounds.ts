import * as THREE from "three";
import { fetchGameFile } from "./assets.ts";
import { SoundKind, type SceneSound } from "../formats/scene2.ts";
import type { LoadedMission } from "./mission.ts";

// Ambient sounds placed in scene2 (rivers, factories, horns, district ambience …).
//   kind 1 = point source, kind 2 = directional cone, kind 3 = non-positional ambience
//   radius[0] = full volume, radius[1] = silent; optional "sound sector" (scene2 object of type 14
//   with a closed volume) limits where the sound is audible.
// Files come from A0.dta (sounds/*.wav, decompressed by tools/dta.ts – `npm run data`).

const MAX_ACTIVE = 32;
const UPDATE_EVERY = 0.25; // s
const REPEAT_PAUSE: [number, number] = [6, 25]; // s between one-shot repeats

const buffers = new Map<string, Promise<AudioBuffer | null>>();
function loadBuffer(ctx: AudioContext, file: string): Promise<AudioBuffer | null> {
  let p = buffers.get(file);
  if (!p) {
    p = fetchGameFile(`sounds/${file}`)
      .then((data) => (data ? ctx.decodeAudioData(data) : null))
      .catch((e) => {
        console.warn("sound", file, e);
        return null;
      });
    buffers.set(file, p);
  }
  return p;
}

/** vertical prism: convex hull of the volume points in the XZ plane + height range (world space) */
export class Zone {
  readonly hull: [number, number][];
  readonly minY: number;
  readonly maxY: number;
  constructor(points: THREE.Vector3[]) {
    this.minY = Math.min(...points.map((p) => p.y));
    this.maxY = Math.max(...points.map((p) => p.y));
    this.hull = convexHull(points.map((p) => [p.x, p.z] as [number, number]));
  }
  contains(p: THREE.Vector3): boolean {
    if (p.y < this.minY - 2 || p.y > this.maxY + 2 || this.hull.length < 3) return false;
    const h = this.hull;
    for (let i = 0; i < h.length; i++) {
      const [ax, az] = h[i];
      const [bx, bz] = h[(i + 1) % h.length];
      if ((bx - ax) * (p.z - az) - (bz - az) * (p.x - ax) < 0) return false;
    }
    return true;
  }
}

function convexHull(pts: [number, number][]): [number, number][] {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o: number[], a: number[], b: number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper: [number, number][] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1)); // counter-clockwise
}

/** sound sectors (scene2 type 14 volumes) by lower-case name, world space */
export function soundZones(mission: LoadedMission): Map<string, Zone> {
  mission.root.updateMatrixWorld(true);
  const toWorld = mission.root.matrixWorld;
  const zones = new Map<string, Zone>();
  for (const o of mission.scene2.objects) {
    if (!o.volumePoints) continue;
    const m = mission.objectMatrices.get(o.name);
    if (!m) continue;
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i < o.volumePoints.length; i += 3) {
      pts.push(new THREE.Vector3(o.volumePoints[i], o.volumePoints[i + 1], o.volumePoints[i + 2]).applyMatrix4(m).applyMatrix4(toWorld));
    }
    zones.set(o.name.toLowerCase(), new Zone(pts));
  }
  return zones;
}

interface Emitter {
  name: string;
  def: SceneSound;
  /** world space */
  position: THREE.Vector3;
  direction: THREE.Vector3;
  zone: Zone | null;
  audio: THREE.Audio<GainNode | PannerNode> | null;
  loading: boolean;
  wanted: boolean;
  lastWanted: number;
  nextPlay: number;
}

export class MissionSounds {
  readonly group = new THREE.Group();
  readonly emitters: Emitter[] = [];
  private master = 1;
  private enabled = false;
  private sinceUpdate = UPDATE_EVERY;
  private time = 0;
  private readonly listenerPos = new THREE.Vector3();
  missingZones = 0;

  private readonly listener: THREE.AudioListener;

  constructor(mission: LoadedMission, listener: THREE.AudioListener) {
    this.listener = listener;
    this.group.name = "sounds";
    const toWorld = mission.root.matrixWorld;
    const zones = soundZones(mission);
    for (const o of mission.scene2.objects) {
      const def = o.sound;
      if (!def || !def.file || !def.autoplay || o.hidden) continue;
      const m = mission.objectMatrices.get(o.name);
      if (!m) continue;
      const world = new THREE.Matrix4().multiplyMatrices(toWorld, m);
      let zone: Zone | null = null;
      if (def.sector) {
        zone = zones.get(def.sector.toLowerCase()) ?? null;
        if (!zone) {
          this.missingZones++;
          continue; // limited to a sector we cannot locate → stay silent rather than play everywhere
        }
      }
      this.emitters.push({
        name: o.name,
        def,
        position: new THREE.Vector3().setFromMatrixPosition(world),
        direction: new THREE.Vector3(0, 0, 1).transformDirection(world),
        zone,
        audio: null,
        loading: false,
        wanted: false,
        lastWanted: -1e9,
        nextPlay: performance.now() / 1000 + Math.random() * 8,
      });
    }
  }

  get count() {
    return this.emitters.length;
  }
  get playing() {
    return this.emitters.filter((e) => e.audio?.isPlaying).length;
  }

  setEnabled(on: boolean) {
    this.enabled = on;
    if (on) void this.listener.context.resume();
    else for (const e of this.emitters) this.stop(e);
    this.sinceUpdate = UPDATE_EVERY;
  }

  setVolume(v: number) {
    this.master = v;
    for (const e of this.emitters) if (e.audio) this.fadeTo(e, e.def.volume * v, 0.05);
  }

  /** call every frame (uses wall-clock time: the render loop clamps dt on slow frames) */
  update(_dt: number) {
    const now = performance.now() / 1000;
    this.sinceUpdate += now - (this.time || now);
    this.time = now;
    if (!this.enabled || this.sinceUpdate < UPDATE_EVERY) return;
    this.sinceUpdate = 0;
    const L = this.listener.getWorldPosition(this.listenerPos);
    const candidates: { e: Emitter; score: number }[] = [];
    for (const e of this.emitters) {
      let score: number;
      if (e.zone && !e.zone.contains(L)) score = Infinity;
      else if (e.def.kind === SoundKind.Ambient) score = 0;
      else score = e.position.distanceTo(L) / Math.max(1, e.def.radius[1]);
      // a little hysteresis so sounds at the edge do not flicker on and off
      if (score < (e.audio ? 1.1 : 1)) candidates.push({ e, score });
    }
    candidates.sort((a, b) => a.score - b.score);
    const keep = new Set(candidates.slice(0, MAX_ACTIVE).map((c) => c.e));
    for (const e of this.emitters) {
      e.wanted = keep.has(e);
      if (e.wanted) e.lastWanted = this.time;
      if (!e.wanted) {
        if (e.audio && this.time - e.lastWanted > 1.5) this.stop(e);
        else if (e.audio) this.fadeTo(e, 0, 0.4);
        continue;
      }
      if (!e.audio) {
        if (!e.loading) void this.start(e);
        continue;
      }
      this.fadeTo(e, e.def.volume * this.master, 0.4);
      if (!e.def.loop && !e.audio.isPlaying && this.time >= e.nextPlay) this.playOnce(e);
    }
  }

  private async start(e: Emitter) {
    e.loading = true;
    const buffer = await loadBuffer(this.listener.context, e.def.file);
    e.loading = false;
    if (!buffer || !e.wanted || !this.enabled || e.audio) return;
    const d = e.def;
    let audio: THREE.Audio<GainNode | PannerNode>;
    if (d.kind === SoundKind.Ambient) {
      audio = new THREE.Audio(this.listener);
    } else {
      const pa = new THREE.PositionalAudio(this.listener);
      pa.setDistanceModel("linear");
      pa.setRefDistance(Math.max(0.1, d.radius[0]));
      pa.setMaxDistance(Math.max(d.radius[0] + 1, d.radius[1]));
      pa.setRolloffFactor(1);
      if (d.kind === SoundKind.Cone && d.cone[1] > 0) {
        pa.setDirectionalCone(THREE.MathUtils.radToDeg(d.cone[0]), THREE.MathUtils.radToDeg(d.cone[1]), 0.15);
      }
      pa.position.copy(e.position);
      pa.lookAt(e.position.clone().add(e.direction));
      audio = pa;
    }
    audio.name = e.name;
    audio.setBuffer(buffer);
    audio.setLoop(d.loop);
    audio.setPlaybackRate(d.pitch > 0.1 ? d.pitch : 1);
    audio.gain.gain.value = 0;
    this.group.add(audio);
    audio.updateMatrixWorld(true);
    e.audio = audio;
    if (d.loop) {
      // start somewhere inside the loop so identical sources (rivers, crowds) are not in phase
      audio.offset = Math.random() * buffer.duration;
      audio.play();
    } else if (this.time >= e.nextPlay) this.playOnce(e);
    this.fadeTo(e, d.volume * this.master, 0.4);
  }

  private playOnce(e: Emitter) {
    const a = e.audio!;
    a.offset = 0;
    a.play();
    const len = (a.buffer?.duration ?? 1) / (e.def.pitch > 0.1 ? e.def.pitch : 1);
    e.nextPlay = this.time + len + REPEAT_PAUSE[0] + Math.random() * (REPEAT_PAUSE[1] - REPEAT_PAUSE[0]);
  }

  private fadeTo(e: Emitter, v: number, t: number) {
    const g = e.audio?.gain.gain;
    if (g) g.setTargetAtTime(v, this.listener.context.currentTime, t / 3);
  }

  private stop(e: Emitter) {
    const a = e.audio;
    if (!a) return;
    if (a.isPlaying) a.stop();
    a.disconnect();
    this.group.remove(a);
    e.audio = null;
  }

  /** short positional effect (door opening …), world position; only while sounds are on */
  async playOneShot(file: string, at: THREE.Vector3, range = 30, volume = 1) {
    if (!this.enabled) return;
    const buffer = await loadBuffer(this.listener.context, file.toLowerCase());
    if (!buffer || !this.enabled) return;
    const a = new THREE.PositionalAudio(this.listener);
    a.setDistanceModel("linear");
    a.setRefDistance(2);
    a.setMaxDistance(range);
    a.setBuffer(buffer);
    a.setVolume(this.master * volume);
    a.position.copy(at);
    this.group.add(a);
    a.updateMatrixWorld(true);
    a.onEnded = () => {
      a.disconnect();
      a.removeFromParent();
    };
    a.play();
  }

  dispose() {
    for (const e of this.emitters) this.stop(e);
    this.group.removeFromParent();
  }
}
