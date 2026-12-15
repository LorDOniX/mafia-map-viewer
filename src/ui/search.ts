import * as THREE from "three";
import type { LoadedMission } from "../world/mission.ts";
import type { PartBatch, PlacementInfo } from "../world/batches.ts";
import { ObjectType, type SceneObject } from "../formats/scene2.ts";
import { scriptOf } from "../formats/script.ts";

export interface SearchItem {
  label: string;
  detail: string;
  category: string;
  /** three.js world space */
  position: THREE.Vector3;
  placement?: PlacementInfo;
  /** scene2 object (non-visual objects and everything with a script) */
  object?: SceneObject;
  /** script text, searched as well */
  script?: string;
  /** false when the object has no known place (position is then 0,0,0) */
  hasPosition?: boolean;
}

export const CATEGORIES: [string, string][] = [
  ["all", "Vše"],
  ["scene4ds", "scene.4ds (terén, město)"],
  ["object", "scene2 – modely"],
  ["cache", "cache.bin – budovy"],
  ["car", "Auta"],
  ["door", "Dveře"],
  ["physical", "Fyzikální objekty"],
  ["human", "Postavy / hráč"],
  ["light", "Světla"],
  ["sound", "Zvuky"],
  ["camera", "Kamery"],
  ["script", "Skripty"],
  ["other", "Ostatní"],
];

function categoryOf(type: number, special?: number): string {
  switch (special) {
    case 4:
    case 8:
      return "car";
    case 6:
      return "door";
    case 0x23:
      return "physical";
    case 2:
    case 0x1b:
      return "human";
    case 5:
      return "script";
  }
  switch (type) {
    case ObjectType.Model:
      return "object";
    case ObjectType.Light:
      return "light";
    case ObjectType.Sound:
      return "sound";
    case ObjectType.Camera:
      return "camera";
    case ObjectType.Script:
      return "script";
  }
  return "other";
}

/** Search index over every placement and every scene2 object of a mission. */
export class MissionSearch {
  readonly items: SearchItem[] = [];
  private readonly mission: LoadedMission;
  /** placement → (batch, index) pairs, for isolating */
  private readonly where = new Map<PlacementInfo, [PartBatch, number][]>();

  constructor(mission: LoadedMission) {
    this.mission = mission;
    const toWorld = (m: THREE.Matrix4) => new THREE.Vector3().setFromMatrixPosition(m).applyMatrix4(mission.root.matrixWorld);
    for (const b of mission.batches) {
      b.placements.forEach((p, i) => {
        let list = this.where.get(p);
        if (!list) this.where.set(p, (list = []));
        list.push([b, i]);
      });
    }
    const scene2ByName = new Map(mission.scene2.objects.map((o) => [o.name, o]));
    for (const p of mission.placements) {
      if (p.source === "scene.4ds") {
        // position = centre of the frame geometry
        const parts = this.where.get(p);
        const g = parts?.[0]?.[0].part.lods[0].geometry;
        const pos = g?.boundingSphere ? g.boundingSphere.center.clone().applyMatrix4(parts![0][0].matrices[parts![0][1]]).applyMatrix4(mission.root.matrixWorld) : toWorld(p.matrix);
        this.items.push({ label: p.name, detail: "scene.4ds", category: "scene4ds", position: pos, placement: p });
      } else if (p.source === "cache.bin") {
        this.items.push({ label: p.model.replace(/^models\//, ""), detail: `cache · ${p.name}`, category: "cache", position: toWorld(p.matrix), placement: p });
      } else {
        const o = scene2ByName.get(p.name);
        const script = o ? scriptOf(o) : null;
        this.items.push({
          label: p.name,
          detail: p.model.replace(/^models\//, "") + (script ? " · skript" : ""),
          category: categoryOf(o?.type ?? 9, o?.specialType),
          position: toWorld(p.matrix),
          placement: p,
          object: o,
          script: script ?? undefined,
        });
      }
    }
    // non-visual scene2 objects (lights, sounds, cameras, scripts…)
    const placed = new Set(mission.placements.filter((p) => p.source === "scene2.bin").map((p) => p.name));
    for (const o of mission.scene2.objects) {
      if (!o.name || placed.has(o.name)) continue;
      const script = scriptOf(o);
      // patches of scene.4ds frames (type 0) only when they carry a script (doors, bridges, triggers)
      if ((o.type === ObjectType.Model || o.type === 0) && !script) continue;
      const m = mission.objectMatrices.get(o.name) ?? mission.sceneModel?.frameMatrices.get(o.name.trim());
      if (!m && !script) continue;
      this.items.push({
        label: o.name,
        detail: `typ ${o.type}${script ? " · skript" : ""}`,
        category: categoryOf(o.type, o.specialType),
        position: m ? toWorld(m) : new THREE.Vector3(),
        object: o,
        script: script ?? undefined,
        hasPosition: !!m,
      });
    }
  }

  query(text: string, category: string, limit = Infinity): SearchItem[] {
    const t = text.trim().toLowerCase();
    const out: SearchItem[] = [];
    for (const it of this.items) {
      if (category !== "all" && it.category !== category) continue;
      if (t && !it.label.toLowerCase().includes(t) && !it.detail.toLowerCase().includes(t) && !it.script?.toLowerCase().includes(t)) continue;
      out.push(it);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Hide every placement that is not in `keep` (null = show all). */
  isolate(keep: Set<PlacementInfo> | null) {
    for (const [p, list] of this.where) {
      const hide = keep !== null && !keep.has(p);
      for (const [b, i] of list) b.setHidden(i, hide);
    }
    this.mission.refreshHidden();
  }
}
