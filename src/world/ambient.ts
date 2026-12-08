// Ambient life: pedestrians and traffic the game would spawn at runtime.
// Model lists come from the mission's own setup objects in scene2.bin (special type 18 = pedestrians,
// 12 = traffic); positions come from check.bin (type 1 = walkway, type 4 = car lane).
// It is a static snapshot around the camera, not a simulation.
import * as THREE from "three";
import { fetchGameFile, loadModel, type ModelTemplate } from "./assets.ts";
import { parseCheckBin, type CheckPoint } from "../formats/navigation.ts";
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

/** small deterministic RNG so a respawn at the same spot looks the same */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

export class AmbientLife {
  readonly group = new THREE.Group();
  defs: AmbientDefs;
  private points: CheckPoint[] | null = null;
  private loaded = false;
  private mission: LoadedMission;

  constructor(mission: LoadedMission) {
    this.mission = mission;
    this.group.name = "ambient";
    this.defs = parseAmbientDefs(mission);
    mission.root.add(this.group);
  }

  private async loadPoints() {
    if (this.loaded) return this.points;
    this.loaded = true;
    const buf = await fetchGameFile(`missions/${this.mission.name}/check.bin`);
    this.points = buf ? parseCheckBin(buf) : null;
    return this.points;
  }

  clear() {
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
    const pts = await this.loadPoints();
    if (!pts) return "mise nemá check.bin, není kam postavy rozmístit";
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

    let peds = 0;
    if (pedestrians.length) {
      const cand = near(1).sort(() => rand() - 0.5);
      for (const i of cand) {
        if (peds >= pedCount) break;
        const p = pts[i].position;
        if (!free(p[0], p[2], 2)) continue;
        placed.push([p[0], p[2]]);
        put(pick(pedestrians).tpl, p, heading(i, 1) + (rand() < 0.5 ? Math.PI : 0), 1.2);
        peds++;
      }
    }
    let nCars = 0;
    if (cars.length) {
      const cand = near(4).sort(() => rand() - 0.5);
      for (const i of cand) {
        if (nCars >= carCount) break;
        const p = pts[i].position;
        if (!free(p[0], p[2], 9)) continue;
        placed.push([p[0], p[2]]);
        put(pickWeighted().tpl, p, heading(i, 4), 0);
        nCars++;
      }
    }

    for (const [tpl, mats] of byModel) this.addInstances(tpl, mats);
    return `${peds} chodců a ${nCars} aut v okruhu ${radius} m`;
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
