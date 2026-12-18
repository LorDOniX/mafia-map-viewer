// Animated characters: skinned meshes driven by the game's .5ds animations.
// The bind-pose mesh of a character (ModelTemplate.skin) is skinned on the GPU; every character gets its
// own small bone hierarchy built from the model's frames and an AnimationMixer playing one looped clip.
import * as THREE from "three";
import { FrameType } from "../formats/fourds.ts";
import { parse5DS, type Anim5DS } from "../formats/fiveds.ts";
import { parseTck, type RootTrack } from "../formats/tck.ts";
import { fetchGameFile, frameLocalMatrix, type ModelTemplate } from "./assets.ts";
import { jointMatrices } from "./skin.ts";

/** LS3D animations run at 25 frames per second */
export const ANIM_FPS = 25;

export interface CharacterClip {
  name: string;
  clip: THREE.AnimationClip;
  anim: Anim5DS;
}

const animCache = new Map<string, Promise<Anim5DS | null>>();
export function loadAnim(name: string): Promise<Anim5DS | null> {
  const key = name.toLowerCase();
  let p = animCache.get(key);
  if (!p) {
    p = fetchGameFile(`anims/${key}.5ds`).then((buf) => {
      if (!buf) return null;
      try {
        return parse5DS(buf);
      } catch (e) {
        console.warn(`anims/${key}.5ds:`, e);
        return null;
      }
    });
    animCache.set(key, p);
  }
  return p;
}

const nodeName = (n: string) => THREE.PropertyBinding.sanitizeNodeName(n.toLowerCase());

/** 5DS → three.js clip; tracks address nodes by sanitized lower-case frame name */
export function toClip(name: string, anim: Anim5DS): THREE.AnimationClip {
  const tracks: THREE.KeyframeTrack[] = [];
  for (const n of anim.nodes) {
    const target = nodeName(n.name);
    if (n.rotation?.values.length) {
      const values: number[] = [];
      let prev: number[] | null = null;
      for (const q of n.rotation.values) {
        // stored w x y z, conjugated like 4DS frames
        let c = [-q[1], -q[2], -q[3], q[0]];
        if (prev && prev[0] * c[0] + prev[1] * c[1] + prev[2] * c[2] + prev[3] * c[3] < 0) c = c.map((x) => -x); // shortest path
        values.push(...c);
        prev = c;
      }
      tracks.push(new THREE.QuaternionKeyframeTrack(`${target}.quaternion`, Array.from(n.rotation.frames, (f) => f / ANIM_FPS), values));
    }
    if (n.position?.values.length)
      tracks.push(new THREE.VectorKeyframeTrack(`${target}.position`, Array.from(n.position.frames, (f) => f / ANIM_FPS), n.position.values.flat()));
    if (n.scale?.values.length)
      tracks.push(new THREE.VectorKeyframeTrack(`${target}.scale`, Array.from(n.scale.frames, (f) => f / ANIM_FPS), n.scale.values.flat()));
  }
  return new THREE.AnimationClip(name, (anim.frameCount - 1) / ANIM_FPS, tracks);
}

const clipCache = new Map<string, Promise<CharacterClip | null>>();
export function loadClip(name: string): Promise<CharacterClip | null> {
  const key = name.toLowerCase();
  let p = clipCache.get(key);
  if (!p) {
    p = loadAnim(key).then((anim) => (anim ? { name: key, anim, clip: toClip(key, anim) } : null));
    clipCache.set(key, p);
  }
  return p;
}

const trackCache = new Map<string, Promise<RootTrack | null>>();
/** anims/<name>.tck – how far the person walks / turns during the animation of that name (null = in place) */
export function loadRootTrack(name: string): Promise<RootTrack | null> {
  const key = name.toLowerCase();
  let p = trackCache.get(key);
  if (!p) {
    p = fetchGameFile(`anims/${key}.tck`).then((buf) => {
      if (!buf) return null;
      try {
        return parseTck(buf);
      } catch (e) {
        console.warn(`anims/${key}.tck:`, e);
        return null;
      }
    });
    trackCache.set(key, p);
  }
  return p;
}

/**
 * Walking speed and facing of an in-place walk cycle, measured on a model: while a foot is on the ground it
 * moves backwards at exactly the walking speed. Returns speed in m/s and the sign of the model's forward z.
 */
export function measureGait(tpl: ModelTemplate, anim: Anim5DS): { speed: number; forward: number } | null {
  const skin = tpl.skin?.frame;
  if (!skin) return null;
  const ids = new Map<string, number>();
  for (const f of tpl.raw.frames) if (f.type === FrameType.Joint && f.boneId !== undefined) ids.set(f.name.toLowerCase(), f.boneId);
  const l = ids.get("l_foot");
  const r = ids.get("r_foot");
  if (l === undefined || r === undefined) return null;
  const pos = (m: THREE.Matrix4 | undefined) => new THREE.Vector3().setFromMatrixPosition(m ?? new THREE.Matrix4());
  const samples: { l: THREE.Vector3; r: THREE.Vector3 }[] = [];
  for (let f = 0; f < anim.frameCount; f++) {
    const j = jointMatrices(tpl.raw, skin, anim, f);
    samples.push({ l: pos(j.get(l)), r: pos(j.get(r)) });
  }
  const v: number[] = [];
  for (let f = 1; f < samples.length; f++) {
    const a = samples[f - 1];
    const b = samples[f];
    const low = a.l.y + b.l.y < a.r.y + b.r.y ? "l" : "r"; // foot on the ground
    v.push((b[low].z - a[low].z) * ANIM_FPS);
  }
  if (!v.length) return null;
  const sorted = [...v].sort((x, y) => x - y);
  const median = sorted[Math.floor(sorted.length / 2)];
  const speed = Math.abs(median);
  if (!(speed > 0.2 && speed < 4)) return null;
  return { speed, forward: median < 0 ? 1 : -1 }; // the planted foot slides opposite to the walking direction
}

/** One animated person: own bone hierarchy + skinned mesh + mixer. */
export class Character {
  /** every living character (shadows.ts hangs a shadow on each) */
  static readonly all = new Set<Character>();
  readonly root = new THREE.Group();
  readonly mixer: THREE.AnimationMixer;
  private action: THREE.AnimationAction | null = null;
  private mesh: THREE.SkinnedMesh;

  readonly tpl: ModelTemplate;

  constructor(tpl: ModelTemplate) {
    this.tpl = tpl;
    const skin = tpl.skin!;
    const nodes = new Map<number, THREE.Object3D>();
    const bones: THREE.Bone[] = new Array(skin.boneCount + 1);
    for (const f of tpl.raw.frames) {
      const isBone = f.type === FrameType.Joint || f === skin.frame;
      const o = isBone ? new THREE.Bone() : new THREE.Object3D();
      o.name = nodeName(f.name);
      frameLocalMatrix(f).decompose(o.position, o.quaternion, o.scale);
      nodes.set(f.index, o);
      const parent = f.parentId > 0 ? nodes.get(f.parentId) : undefined;
      (parent ?? this.root).add(o);
      if (f.type === FrameType.Joint && f.boneId !== undefined && f.boneId < skin.boneCount) bones[f.boneId] = o as THREE.Bone;
    }
    bones[skin.boneCount] = nodes.get(skin.frame.index) as THREE.Bone;
    const lod = skin.frame.skin![0];
    const inverses = [...lod.bones.map((b) => new THREE.Matrix4().fromArray(b.inverseBind)), new THREE.Matrix4()];
    for (let i = 0; i < bones.length; i++) if (!bones[i]) bones[i] = new THREE.Bone(); // malformed model: dangling bone
    const skeleton = new THREE.Skeleton(bones, inverses);
    this.mesh = new THREE.SkinnedMesh(skin.geometry, skin.materials.length === 1 ? skin.materials[0] : skin.materials);
    this.mesh.bind(skeleton, new THREE.Matrix4());
    this.mesh.frustumCulled = false; // bounds move with the animation
    this.root.add(this.mesh);

    // other visible parts (hats, props) follow the frame they hang on
    for (const part of tpl.parts) {
      if (part.frame === skin.frame || part.billboardAxis !== undefined) continue;
      const lod0 = part.lods[0];
      const node = nodes.get(part.frame.index);
      if (!lod0 || !node) continue;
      node.add(new THREE.Mesh(lod0.geometry, lod0.materials.length === 1 ? lod0.materials[0] : lod0.materials));
    }
    this.mixer = new THREE.AnimationMixer(this.root);
    Character.all.add(this);
  }

  get skeleton(): THREE.Skeleton {
    return this.mesh.skeleton;
  }

  /** shot dead (shooting.ts): plays its death clip once, no other animation takes over */
  dead = false;

  /** play a looped clip, starting at a given phase (0..1) */
  play(clip: CharacterClip, phase = 0, timeScale = 1) {
    if (this.dead) return;
    const action = this.mixer.clipAction(clip.clip);
    action.setLoop(THREE.LoopRepeat, Infinity);
    action.timeScale = timeScale;
    if (this.action && this.action !== action) {
      action.reset().play();
      this.action.crossFadeTo(action, 0.25, false);
    } else action.play();
    action.time = phase * clip.clip.duration;
    this.action = action;
  }

  /** play a clip once and hold its last frame */
  playOnce(clip: CharacterClip, timeScale = 1, fade = 0.15) {
    if (this.dead) return;
    const action = this.mixer.clipAction(clip.clip);
    action.setLoop(THREE.LoopOnce, 1);
    action.clampWhenFinished = true;
    action.timeScale = timeScale;
    action.reset().play();
    if (this.action && this.action !== action) this.action.crossFadeTo(action, fade, false);
    this.action = action;
  }

  update(dt: number) {
    this.mixer.update(dt);
  }

  /** fall dead with the given clip (held on its last frame) */
  kill(clip: CharacterClip | null) {
    if (this.dead) return;
    if (clip) this.playOnce(clip, 1, 0.08);
    this.dead = true;
  }

  /** lip-sync: 0 = closed (the model as authored) … 1 = jaw fully open; no-op for heads without morphs */
  setMouth(w: number) {
    const i = this.tpl.skin?.mouth;
    const inf = this.mesh.morphTargetInfluences;
    if (i !== undefined && inf && i < inf.length) inf[i] = w;
  }

  dispose() {
    Character.all.delete(this);
    this.mixer.stopAllAction();
    this.root.removeFromParent();
    this.mesh.skeleton.dispose();
  }
}

/** animated, standing versions of the characters placed in scene2 (pump attendants, Tommy…) */
export async function spawnScenePeople(people: { tpl: ModelTemplate; placement: { matrix: THREE.Matrix4 } }[], parent: THREE.Object3D): Promise<Character[]> {
  if (!people.length) return [];
  const clips = (await Promise.all(["stuj", "nuda01", "nuda02"].map(loadClip))).filter((c): c is CharacterClip => !!c);
  return people.map(({ tpl, placement }, i) => {
    const ch = new Character(tpl);
    placement.matrix.decompose(ch.root.position, ch.root.quaternion, ch.root.scale);
    parent.add(ch.root);
    if (clips.length) ch.play(clips[i % clips.length], (i * 0.37) % 1);
    return ch;
  });
}
