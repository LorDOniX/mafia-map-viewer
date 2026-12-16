// Map objects that play their own looping .5ds animation: a model whose 4DS has the "animated" flag
// (last byte of the file) plays models/<name>.5ds – windmill sails (xvetrnik, @rvetr1), the steamer's
// paddle wheel and flag (kolo, xplacht, parnikbasa), shore waves (pobrezi), candle flames (9kssvic*),
// a cobweb, the cinema projector… – and a mission with missions/<name>/scene.5ds animates frames of its
// scene.4ds the same way (the paddle wheel Cylinder05 in mise14-parnik).
// Versions 20 and 4 are read (4 = racek, 9svicen2 – their models are not flagged and no map uses them); 11
// (the drawbridges of mise13 / intermezzo4, which doors.ts already moves) are skipped.
import * as THREE from "three";
import { parse5DS, type Anim5DS } from "../formats/fiveds.ts";
import { FrameType } from "../formats/fourds.ts";
import { fetchGameFile, frameLocalMatrix, type ModelPart, type ModelTemplate } from "./assets.ts";
import type { PlacementInfo } from "./batches.ts";
import { toClip } from "./characters.ts";

export interface AnimatedDef {
  tpl: ModelTemplate;
  /** null = frames of the mission's scene.4ds */
  placement: PlacementInfo | null;
  /** the parts to draw (scene.4ds: only the animated frames and what hangs below them) */
  parts: ModelPart[];
  anim: Anim5DS;
}

// 5DS node names sometimes end in a tab
const nodeName = (n: string) => THREE.PropertyBinding.sanitizeNodeName(n.trim().toLowerCase());

const animCache = new Map<string, Promise<Anim5DS | null>>();

/** models/x.5ds / missions/m/scene.5ds, null when missing or not version 20 */
export function loadObjectAnim(path: string): Promise<Anim5DS | null> {
  const key = path.toLowerCase();
  let p = animCache.get(key);
  if (!p) {
    p = fetchGameFile(key).then((buf) => {
      if (!buf) return null;
      try {
        const a = parse5DS(buf);
        for (const n of a.nodes) n.name = n.name.trim();
        return a.nodes.length ? a : null;
      } catch {
        return null; // older 5DS versions
      }
    });
    animCache.set(key, p);
  }
  return p;
}

/**
 * Does the animation loop by itself? Spins end at a symmetric angle of the part (fan 90°, paddle wheel 180°),
 * everything else back where it started. The two letiste scene.5ds only nudge the airport gate by 6° – a
 * scripted crash, not a loop – so a mission's scene.5ds plays only when this holds.
 */
export function loopsByItself(anim: Anim5DS): boolean {
  const same = (a: number[], b: number[]) => a.every((x, i) => Math.abs(x - b[i]) < 0.01);
  return anim.nodes.every((n) => {
    const r = n.rotation?.values;
    if (r && r.length > 1) {
      const q0 = r[0], q1 = r[r.length - 1];
      const dot = Math.min(1, Math.abs(q0[0] * q1[0] + q0[1] * q1[1] + q0[2] * q1[2] + q0[3] * q1[3]));
      const angle = 2 * Math.acos(dot);
      if (angle > 0.01 && angle < THREE.MathUtils.degToRad(10)) return false;
    }
    for (const t of [n.position?.values, n.scale?.values]) if (t && t.length > 1 && !same(t[0], t[t.length - 1])) return false;
    return true;
  });
}

/** scene.4ds parts whose frame (or a frame above it) is animated by the scene.5ds */
export function animatedSceneParts(tpl: ModelTemplate, anim: Anim5DS): ModelPart[] {
  const names = new Set(anim.nodes.map((n) => n.name.toLowerCase()));
  const byIndex = new Map(tpl.raw.frames.map((f) => [f.index, f]));
  const animated = (index: number) => {
    for (let f = byIndex.get(index), guard = 0; f && guard < 64; f = f.parentId ? byIndex.get(f.parentId) : undefined, guard++)
      if (names.has(f.name.trim().toLowerCase())) return true;
    return false;
  };
  return tpl.parts.filter((p) => animated(p.frame.index));
}

interface Animated {
  root: THREE.Group;
  mixer: THREE.AnimationMixer;
}

export class AnimatedObjects {
  readonly group = new THREE.Group();
  private readonly list: Animated[] = [];

  constructor(parent: THREE.Object3D) {
    this.group.name = "animated objects";
    parent.add(this.group);
  }

  get count() {
    return this.list.length;
  }

  init(defs: AnimatedDef[]) {
    for (const d of defs) {
      const root = this.build(d);
      if (!root) continue;
      const mixer = new THREE.AnimationMixer(root);
      const clip = toClip(d.tpl.name, d.anim);
      const action = mixer.clipAction(clip);
      action.setLoop(THREE.LoopRepeat, Infinity);
      action.play();
      // objects of the same kind should not move in lockstep (windmills along a road)
      if (d.placement) action.time = (d.placement.index * 0.613) % Math.max(clip.duration, 0.04);
      mixer.update(0);
      this.list.push({ root, mixer });
    }
  }

  /**
   * The model as a frame hierarchy: only the frames from the top-most animated / drawn ones down, each with
   * its local transform so the clip can move it; the frame above hangs at its fixed model-space place.
   */
  private build(d: AnimatedDef): THREE.Group | null {
    const { tpl } = d;
    const frames = tpl.raw.frames;
    const byIndex = new Map(frames.map((f) => [f.index, f]));
    const animatedNames = new Set(d.anim.nodes.map((n) => n.name.toLowerCase()));
    const drawn = new Set(d.parts.map((p) => p.frame.index));
    // frames that need a node: drawn ones and animated ones, plus everything between them and their top frame
    const needed = new Set<number>();
    for (const f of frames) {
      if (!drawn.has(f.index) && !animatedNames.has(f.name.trim().toLowerCase())) continue;
      // walk up to the top-most animated ancestor (for the scene) or the model root (for a model)
      const chain: number[] = [];
      let top = -1;
      for (let g: typeof f | undefined = f, guard = 0; g && guard < 64; g = g.parentId ? byIndex.get(g.parentId) : undefined, guard++) {
        chain.push(g.index);
        if (animatedNames.has(g.name.trim().toLowerCase())) top = chain.length;
      }
      const keep = d.placement ? chain.length : top;
      if (keep <= 0) continue;
      for (const i of chain.slice(0, keep)) needed.add(i);
    }
    if (!needed.size) return null;
    const root = new THREE.Group();
    root.name = tpl.name;
    if (d.placement) {
      root.matrixAutoUpdate = false;
      root.matrix.copy(d.placement.matrix);
      root.userData.placement = d.placement;
    }
    const nodes = new Map<number, THREE.Object3D>();
    for (const f of frames) {
      if (!needed.has(f.index)) continue;
      const o = new THREE.Object3D();
      o.name = nodeName(f.name);
      frameLocalMatrix(f).decompose(o.position, o.quaternion, o.scale);
      nodes.set(f.index, o);
    }
    // frames come parents first; a node whose parent is not built hangs at the parent's model-space place
    for (const f of frames) {
      const o = nodes.get(f.index);
      if (!o) continue;
      const parent = f.parentId ? nodes.get(f.parentId) : undefined;
      if (parent) parent.add(o);
      else if (f.parentId && byIndex.get(f.parentId)) {
        const holder = new THREE.Group();
        holder.matrixAutoUpdate = false;
        holder.matrix.copy(tpl.frameMatrices.get(byIndex.get(f.parentId)!.name) ?? new THREE.Matrix4());
        holder.add(o);
        root.add(holder);
      } else root.add(o);
    }
    for (const part of d.parts) {
      if (part.billboardAxis !== undefined || part.frame.type === FrameType.Sector || /wcol/i.test(part.name)) continue;
      const lod = part.lods[0];
      const node = nodes.get(part.frame.index);
      if (!lod || !node) continue;
      const mesh = new THREE.Mesh(lod.geometry, lod.materials.length === 1 ? lod.materials[0] : lod.materials);
      mesh.name = part.name;
      mesh.userData.placement = d.placement ?? undefined;
      node.add(mesh);
    }
    this.group.add(root);
    return root;
  }

  update(dt: number) {
    dt = Math.min(dt, 0.1);
    for (const a of this.list) a.mixer.update(dt);
  }

  dispose() {
    for (const a of this.list) a.mixer.stopAllAction();
    this.group.removeFromParent();
  }
}
