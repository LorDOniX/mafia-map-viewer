// Mission comparison: which scene2.bin objects and cache.bin buildings differ between the open
// mission and another one (missions reuse the city but add, remove or move things).
// scene.4ds itself is not compared (it is huge and mostly identical between city missions).
import * as THREE from "three";
import { fetchGameFile, frameLocalMatrix } from "./assets.ts";
import { parseScene2, parseCacheBin, ObjectType, type SceneObject } from "../formats/scene2.ts";
import type { LoadedMission } from "./mission.ts";
import type { PlacementInfo } from "./batches.ts";

export type DiffKind = "added" | "removed" | "changed";

export interface DiffEntry {
  kind: DiffKind;
  source: "scene2.bin" | "cache.bin";
  name: string;
  model: string;
  detail: string;
  /** mission-local position */
  local: THREE.Vector3;
  /** placement in the open mission (added / changed) */
  placement?: PlacementInfo;
}

export const DIFF_COLORS: Record<DiffKind, number> = { added: 0x50e070, removed: 0xff5050, changed: 0xffc040 };

const objLocal = (o: SceneObject) =>
  frameLocalMatrix({ position: o.position ?? [0, 0, 0], rotation: o.rotation ?? [0, 0, 0, 1], scale: o.scale ?? [1, 1, 1] });

export async function compareMissions(cur: LoadedMission, otherName: string): Promise<DiffEntry[]> {
  const base = `missions/${otherName}`;
  const [s2buf, cbuf] = await Promise.all([fetchGameFile(`${base}/scene2.bin`), fetchGameFile(`${base}/cache.bin`)]);
  if (!s2buf) throw new Error(`${otherName}: chybí scene2.bin`);
  const other = parseScene2(s2buf);
  const otherCache = cbuf ? parseCacheBin(cbuf) : [];
  const out: DiffEntry[] = [];
  const pos = (m: THREE.Matrix4) => new THREE.Vector3().setFromMatrixPosition(m);

  // ---- scene2 objects (models), matched by name ----
  const byName = new Map(other.objects.map((o) => [o.name, o]));
  const cache = new Map<string, THREE.Matrix4>();
  const resolve = (o: SceneObject, depth = 0): THREE.Matrix4 => {
    const c = cache.get(o.name);
    if (c) return c;
    let m = objLocal(o);
    if (o.parent && depth < 32) {
      const p = byName.get(o.parent);
      const pm = p && p !== o ? resolve(p, depth + 1) : cur.sceneModel?.frameMatrices.get(o.parent);
      if (pm) m = pm.clone().multiply(m);
    }
    cache.set(o.name, m);
    return m;
  };
  const isModel = (o: SceneObject) => o.type === ObjectType.Model && !!o.model;
  const curPlacement = new Map<string, PlacementInfo>();
  for (const p of cur.placements) if (p.source === "scene2.bin") curPlacement.set(p.name, p);

  const seen = new Set<string>();
  for (const o of cur.scene2.objects) {
    if (!isModel(o) || !o.name) continue;
    seen.add(o.name);
    const m = cur.objectMatrices.get(o.name);
    if (!m) continue;
    const here = pos(m);
    const p = curPlacement.get(o.name);
    const theirs = byName.get(o.name);
    if (!theirs || !isModel(theirs)) {
      if (!o.hidden) out.push({ kind: "added", source: "scene2.bin", name: o.name, model: o.model!, detail: o.model!, local: here, placement: p });
      continue;
    }
    const changes: string[] = [];
    if (theirs.model !== o.model) changes.push(`model ${theirs.model} → ${o.model}`);
    const d = pos(resolve(theirs)).distanceTo(here);
    if (d > 0.25) changes.push(`posunuto o ${d.toFixed(1)} m`);
    if (!!theirs.hidden !== !!o.hidden) changes.push(o.hidden ? "tady skrytý" : `skrytý v ${otherName}`);
    if (changes.length) out.push({ kind: "changed", source: "scene2.bin", name: o.name, model: o.model!, detail: changes.join(", "), local: here, placement: p });
  }
  for (const o of other.objects) {
    if (!isModel(o) || !o.name || seen.has(o.name) || o.hidden) continue;
    out.push({ kind: "removed", source: "scene2.bin", name: o.name, model: o.model!, detail: `jen v ${otherName}`, local: pos(resolve(o)) });
  }

  // ---- cache.bin instances, matched by model + position (10 cm grid) ----
  const key = (model: string, p: ArrayLike<number>) => `${model}|${Math.round(p[0] * 10)}|${Math.round(p[1] * 10)}|${Math.round(p[2] * 10)}`;
  const theirs = new Map<string, { name: string; model: string; p: number[] }[]>();
  for (const c of otherCache)
    for (const i of c.instances) {
      const k = key(i.model, i.position);
      const list = theirs.get(k) ?? [];
      list.push({ name: c.name, model: i.model, p: i.position });
      theirs.set(k, list);
    }
  for (const p of cur.placements) {
    if (p.source !== "cache.bin") continue;
    const here = pos(p.matrix);
    const model = p.model.replace(/^models\//, "");
    const k = key(model, [here.x, here.y, here.z]);
    const list = theirs.get(k);
    if (list?.length) list.pop();
    else out.push({ kind: "added", source: "cache.bin", name: p.name, model, detail: `${model} (blok ${p.name})`, local: here, placement: p });
  }
  for (const list of theirs.values())
    for (const t of list)
      out.push({ kind: "removed", source: "cache.bin", name: t.name, model: t.model, detail: `${t.model} jen v ${otherName}`, local: new THREE.Vector3(...t.p) });

  return out;
}

/** vertical pins over every difference, visible through buildings */
export function diffPins(entries: DiffEntry[]): THREE.Group {
  const g = new THREE.Group();
  g.name = "mission-diff";
  const byKind = new Map<DiffKind, { lines: number[]; tops: number[] }>();
  for (const e of entries) {
    let b = byKind.get(e.kind);
    if (!b) byKind.set(e.kind, (b = { lines: [], tops: [] }));
    const { x, y, z } = e.local;
    b.lines.push(x, y, z, x, y + 12, z);
    b.tops.push(x, y + 12, z);
  }
  for (const [kind, b] of byKind) {
    const color = DIFF_COLORS[kind];
    const lg = new THREE.BufferGeometry();
    lg.setAttribute("position", new THREE.Float32BufferAttribute(b.lines, 3));
    const lines = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.8, fog: false }));
    const pg = new THREE.BufferGeometry();
    pg.setAttribute("position", new THREE.Float32BufferAttribute(b.tops, 3));
    const pts = new THREE.Points(pg, new THREE.PointsMaterial({ color, size: 7, sizeAttenuation: false, depthTest: false, fog: false }));
    lines.renderOrder = pts.renderOrder = 10;
    lines.frustumCulled = pts.frustumCulled = false;
    g.add(lines, pts);
  }
  return g;
}
