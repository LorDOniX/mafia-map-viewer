// Traffic lights. road.bin marks 32 crossroads of FREERIDE with a semaphore (u8 after the position);
// the lamps are the RED / ORANGE / GREEN frames of models/semafor.4ds (97 posts in FREERIDE), each
// with a glow child. The two road axes of a crossroad take turns; a post belongs to the axis its
// local z (direction of the traffic it faces) is parallel to. Cars (ambient.ts) stop at red.
import * as THREE from "three";
import { fetchGameFile, type ModelTemplate, type ModelPart, type ModelGlow } from "./assets.ts";
import { parseRoadBin, type RoadData } from "../formats/navigation.ts";
import type { PlacementInfo } from "./batches.ts";
import type { LoadedMission } from "./mission.ts";

export const Light = { Green: 0, Orange: 1, Red: 2 } as const;
const COLOR_FRAMES: Record<string, number> = { green: Light.Green, orange: Light.Orange, red: Light.Red };

const colorCache = new WeakMap<ModelTemplate, Map<number, number | null>>();
/** Light of a frame (or any of its ancestors) of a traffic light model, null for other frames */
export function signalColor(tpl: ModelTemplate, frameIndex: number): number | null {
  if (!/(^|\/)semafor\.4ds$/i.test(tpl.name)) return null;
  let cache = colorCache.get(tpl);
  if (!cache) colorCache.set(tpl, (cache = new Map()));
  if (cache.has(frameIndex)) return cache.get(frameIndex)!;
  const byIndex = new Map(tpl.raw.frames.map((f) => [f.index, f]));
  let f = byIndex.get(frameIndex);
  let res: number | null = null;
  for (let guard = 0; f && guard < 16; guard++) {
    const c = COLOR_FRAMES[f.name.toLowerCase()];
    if (c !== undefined) {
      res = c;
      break;
    }
    f = f.parentId ? byIndex.get(f.parentId) : undefined;
  }
  cache.set(frameIndex, res);
  return res;
}

// one cycle: axis A green, A orange, all red, axis B green, B orange, all red
const GREEN = 12;
const ORANGE = 3;
const CLEAR = 1.5;
const CYCLE = 2 * (GREEN + ORANGE + CLEAR);

export class TrafficSignals {
  private time = 0;
  /** per crossroad with a semaphore: first road axis (xz, normalised) + phase offset */
  private readonly crossings = new Map<number, { axis: THREE.Vector2; offset: number; pos: THREE.Vector3 }>();

  constructor(road: RoadData) {
    road.crossroads.forEach((c, i) => {
      if (!c.semaphore || !c.arms.length) return;
      const t = road.crossroads[c.arms[0].target].position;
      const axis = new THREE.Vector2(t[0] - c.position[0], t[2] - c.position[2]).normalize();
      this.crossings.set(i, { axis, offset: (i * 7.37) % CYCLE, pos: new THREE.Vector3(...c.position) });
    });
  }

  get count() {
    return this.crossings.size;
  }

  update(dt: number) {
    this.time += dt;
  }

  has(cr: number) {
    return this.crossings.has(cr);
  }

  /** 0 = axis A, 1 = axis B for a direction (mission space) at crossroad `cr` */
  group(cr: number, dir: THREE.Vector3): number {
    const c = this.crossings.get(cr);
    if (!c) return 0;
    const len = Math.hypot(dir.x, dir.z) || 1;
    return Math.abs((c.axis.x * dir.x + c.axis.y * dir.z) / len) >= Math.SQRT1_2 ? 0 : 1;
  }

  light(cr: number, group: number): number {
    const c = this.crossings.get(cr);
    if (!c) return Light.Green;
    let t = (this.time + c.offset) % CYCLE;
    if (group === 1) t = (t + CYCLE / 2) % CYCLE;
    if (t < GREEN) return Light.Green;
    if (t < GREEN + ORANGE) return Light.Orange;
    return Light.Red;
  }

  /** nearest crossroad with a semaphore within `max` metres (xz), -1 if none */
  nearest(p: THREE.Vector3, max: number): number {
    let best = -1;
    let bestD = max * max;
    for (const [i, c] of this.crossings) {
      const d = (c.pos.x - p.x) ** 2 + (c.pos.z - p.z) ** 2;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }
}

interface Post {
  placement: PlacementInfo;
  cr: number;
  group: number;
}

/** the lamps of all traffic light posts, switched every frame */
export class SignalLamps {
  readonly group = new THREE.Group();
  traffic: TrafficSignals | null = null;
  private posts: { tpl: ModelTemplate; list: Post[]; parts: { part: ModelPart; color: number; mesh: THREE.InstancedMesh }[]; glows: { glow: ModelGlow; color: number }[] }[] = [];
  private glowPoints = new Map<THREE.Texture, { points: THREE.Points; attr: THREE.BufferAttribute }>();
  private lastKey = "";
  private readonly mission: LoadedMission;

  constructor(mission: LoadedMission) {
    this.mission = mission;
    this.group.name = "signals";
    mission.layers.objects.add(this.group);
  }

  get count() {
    return this.posts.reduce((s, p) => s + p.list.length, 0);
  }

  async init() {
    const m = this.mission;
    const buf = await fetchGameFile(`missions/${m.name}/road.bin`);
    if (buf) {
      try {
        this.traffic = new TrafficSignals(parseRoadBin(buf));
      } catch (e) {
        console.warn("road.bin", e);
      }
    }
    const byTpl = new Map<ModelTemplate, PlacementInfo[]>();
    for (const s of m.signals) {
      let l = byTpl.get(s.tpl);
      if (!l) byTpl.set(s.tpl, (l = []));
      l.push(s.placement);
    }
    const p = new THREE.Vector3();
    const z = new THREE.Vector3();
    for (const [tpl, placements] of byTpl) {
      const list: Post[] = placements.map((placement, k) => {
        p.setFromMatrixPosition(placement.matrix);
        z.set(0, 0, 1).transformDirection(placement.matrix);
        const cr = this.traffic ? this.traffic.nearest(p, 45) : -1;
        return { placement, cr, group: cr >= 0 ? this.traffic!.group(cr, z) : k % 2 };
      });
      const parts = tpl.parts
        .map((part) => ({ part, color: signalColor(tpl, part.frame.index) }))
        .filter((x): x is { part: ModelPart; color: number } => x.color !== null && !!x.part.lods[0])
        .map(({ part, color }) => {
          const lod = part.lods[0];
          const mesh = new THREE.InstancedMesh(lod.geometry, lod.materials.length === 1 ? lod.materials[0] : lod.materials, list.length);
          mesh.name = `${tpl.name}:${part.name}`;
          mesh.frustumCulled = false;
          this.group.add(mesh);
          return { part, color, mesh };
        });
      const glows = tpl.glows.map((glow) => ({ glow, color: signalColor(tpl, glow.frameIndex) })).filter((x): x is { glow: ModelGlow; color: number } => x.color !== null);
      for (const { glow } of glows) {
        if (this.glowPoints.has(glow.texture)) continue;
        const attr = new THREE.BufferAttribute(new Float32Array(placements.length * 3 * 4), 3);
        attr.setUsage(THREE.DynamicDrawUsage);
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", attr);
        const mat = new THREE.PointsMaterial({ map: glow.texture, size: glow.size, sizeAttenuation: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: true });
        const points = new THREE.Points(geo, mat);
        points.frustumCulled = false;
        points.name = `signal glow:${glow.texture.name}`;
        m.layers.glows.add(points);
        this.glowPoints.set(glow.texture, { points, attr });
      }
      this.posts.push({ tpl, list, parts, glows });
    }
    this.update(0);
  }

  update(dt: number) {
    if (!this.posts.length) return;
    this.traffic?.update(dt);
    const lights = this.posts.map((p) => p.list.map((post, k) => (this.traffic && post.cr >= 0 ? this.traffic.light(post.cr, post.group) : (Math.floor(performance.now() / 15000) + k) % 2 ? Light.Red : Light.Green)));
    const key = lights.map((l) => l.join("")).join("|");
    if (key === this.lastKey) return;
    this.lastKey = key;
    const zero = new THREE.Matrix4().makeScale(0, 0, 0);
    const m = new THREE.Matrix4();
    const v = new THREE.Vector3();
    const fill = new Map<THREE.Texture, number>();
    this.posts.forEach((p, i) => {
      for (const { part, color, mesh } of p.parts) {
        p.list.forEach((post, k) => mesh.setMatrixAt(k, lights[i][k] === color ? m.multiplyMatrices(post.placement.matrix, part.matrix) : zero));
        mesh.instanceMatrix.needsUpdate = true;
      }
      for (const { glow, color } of p.glows) {
        const g = this.glowPoints.get(glow.texture)!;
        let n = fill.get(glow.texture) ?? 0;
        p.list.forEach((post, k) => {
          if (lights[i][k] !== color || n * 3 + 3 > g.attr.array.length) return;
          v.setFromMatrixPosition(glow.matrix).applyMatrix4(post.placement.matrix);
          g.attr.setXYZ(n++, v.x, v.y, v.z);
        });
        fill.set(glow.texture, n);
      }
    });
    for (const [tex, g] of this.glowPoints) {
      g.points.geometry.setDrawRange(0, fill.get(tex) ?? 0);
      g.attr.needsUpdate = true;
    }
  }

  dispose() {
    for (const p of this.posts) for (const x of p.parts) x.mesh.dispose();
    for (const g of this.glowPoints.values()) {
      g.points.geometry.dispose();
      g.points.removeFromParent();
    }
    this.group.removeFromParent();
  }
}
