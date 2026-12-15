import * as THREE from "three";
import type { LoadedMission } from "../world/mission.ts";
import type { PartBatch, PlacementInfo } from "../world/batches.ts";
import { MtlFlag } from "../formats/fourds.ts";
import type { MergedChunk } from "../world/merge.ts";
import type { SceneObject } from "../formats/scene2.ts";
import { scriptOf, highlightScript } from "../formats/script.ts";

const TYPE_NAMES: Record<number, string> = { 0: "patch", 2: "světlo", 3: "kamera", 4: "zvuk", 6: "dummy", 9: "model", 14: "zvukový sektor", 12: "occluder", 0x99: "sektor", 0x9a: "lightmapa", 0x9b: "skript" };
const SPECIAL_NAMES: Record<number, string> = { 2: "hráč", 4: "auto", 5: "skript", 6: "dveře", 8: "veřejné vozidlo", 12: "provoz", 18: "chodci", 20: "zvedací most", 0x15: "pes", 0x19: "pumpa", 0x1b: "postava", 0x23: "fyzikální objekt" };

export interface Hit {
  batch: PartBatch;
  placement: PlacementInfo;
  point: THREE.Vector3;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const f1 = (v: number) => v.toFixed(1);

/** Click-to-inspect: raycast against all instanced batches, show info and a highlight box. */
export class Inspector {
  private readonly raycaster = new THREE.Raycaster();
  private readonly box = new THREE.Box3Helper(new THREE.Box3(), 0xffcc33);
  private readonly panel: HTMLElement;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  current: Hit | null = null;
  /** called by "Přiletět" */
  onFlyTo?: (target: THREE.Vector3, radius: number) => void;
  /** called by "Najít stejné" */
  onFindSame?: (model: string) => void;
  /** a quoted object name in a script was clicked */
  onOpenObject?: (name: string) => void;

  constructor(scene: THREE.Scene, camera: THREE.PerspectiveCamera, panel: HTMLElement) {
    this.scene = scene;
    this.camera = camera;
    this.panel = panel;
    this.box.visible = false;
    (this.box.material as THREE.LineBasicMaterial).depthTest = false;
    this.box.renderOrder = 999;
    scene.add(this.box);
    this.raycaster.far = 2000;
  }

  pick(mission: LoadedMission, ndc: THREE.Vector2): Hit | null {
    this.raycaster.setFromCamera(ndc, this.camera);
    const targets: THREE.Object3D[] = [];
    for (const id of ["scene4ds", "objects", "cache"] as const) if (mission.layers[id].visible) targets.push(mission.layers[id]);
    const hits = this.raycaster.intersectObjects(targets, true);
    for (const h of hits) {
      if (!h.object.visible) continue;
      const chunk = h.object.userData.chunk as MergedChunk | undefined;
      if (chunk && h.faceIndex != null) {
        const r = chunk.placementFor(h.faceIndex);
        if (r) return { ...r, point: h.point };
        continue;
      }
      const mesh = h.object as THREE.InstancedMesh;
      const batch = mesh.userData.batch as PartBatch | undefined;
      if (!batch || h.instanceId === undefined) continue;
      const placement = batch.placementFor(mesh, h.instanceId);
      if (!placement) continue;
      return { batch, placement, point: h.point };
    }
    return null;
  }

  /** Highlight + describe a placement (all parts of its model). */
  show(mission: LoadedMission, hit: Hit | null) {
    this.current = hit;
    if (!hit) {
      this.box.visible = false;
      this.panel.hidden = true;
      return;
    }
    const p = hit.placement;
    // bounding box over every part of this placement
    const bb = new THREE.Box3();
    const parts = mission.batches.filter((b) => b.placements.includes(p));
    for (const b of parts) {
      const i = b.placements.indexOf(p);
      const g = b.part.lods[0].geometry;
      if (!g.boundingBox) g.computeBoundingBox();
      bb.union(g.boundingBox!.clone().applyMatrix4(b.matrices[i]).applyMatrix4(mission.root.matrixWorld));
    }
    this.box.box.copy(bb);
    this.box.visible = true;

    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scl = new THREE.Vector3();
    p.matrix.decompose(pos, quat, scl);
    const euler = new THREE.Euler().setFromQuaternion(quat, "YXZ");
    const deg = (r: number) => ((r * 180) / Math.PI).toFixed(0);

    const part = hit.batch.part;
    const lod = part.lods[0];
    const textures = new Set<string>();
    for (const m of lod.materials) {
      const mm = m as THREE.MeshLambertMaterial;
      if (mm.map?.name) textures.add(mm.map.name);
    }
    const raw = hit.batch.part.frame;
    const instCount = hit.batch.placements.length;
    const so = p.source === "scene2.bin" ? mission.scene2.objects.find((o) => o.name === p.name) : undefined;
    const tris = (lod.geometry.index?.count ?? 0) / 3;

    const rows: [string, string][] = [
      ["Objekt", esc(p.name || "–")],
      ["Zdroj", p.source],
      ["Model", esc(p.model)],
      ["Část (frame)", `${esc(part.name)}${raw.params ? ` <small>${esc(raw.params)}</small>` : ""}`],
      ["Pozice", `${f1(pos.x)}, ${f1(pos.y)}, ${f1(pos.z)}`],
      ["Rotace (Y/X/Z)", `${deg(euler.y)}°, ${deg(euler.x)}°, ${deg(euler.z)}°`],
      ["Měřítko", `${scl.x.toFixed(2)}, ${scl.y.toFixed(2)}, ${scl.z.toFixed(2)}`],
    ];
    if (p.parent) rows.push(["Rodič", esc(p.parent)]);
    if (so) rows.push(["Typ", `${TYPE_NAMES[so.type] ?? so.type}${so.specialType ? ` / ${SPECIAL_NAMES[so.specialType] ?? so.specialType}` : ""}`]);
    rows.push(["Geometrie", `${tris} troj. · ${part.lods.length} LOD${part.billboardAxis !== undefined ? " · billboard" : ""}`]);
    rows.push(["Instancí modelu", String(instCount)]);
    if (textures.size) rows.push(["Textury", [...textures].map(esc).join("<br>")]);
    const mtlFlags = lod.materials
      .map((m) => (m.userData.flags as number | undefined) ?? 0)
      .reduce((a, b) => a | b, 0);
    const tags = [
      mtlFlags & MtlFlag.ColorKey && "color key",
      mtlFlags & MtlFlag.Additive && "aditivní",
      mtlFlags & MtlFlag.EnvTex && "env mapa",
      mtlFlags & (MtlFlag.DiffuseTexAnim | MtlFlag.OpacityTexAnim) && "animovaná",
      mtlFlags & MtlFlag.DoubleSided && "oboustranný",
    ].filter(Boolean);
    if (tags.length) rows.push(["Materiál", tags.join(", ")]);

    this.panel.innerHTML =
      `<button class="close" title="Zavřít">×</button><h2>Objekt</h2><table>${rows.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join("")}</table>` +
      `<div class="actions"><button data-act="fly">Přiletět</button><button data-act="same">Najít stejné (${instCount})</button><button data-act="copy">Kopírovat pozici</button>${
        p.model.startsWith("models/") ? `<a class="btn" target="_blank" href="models.html#${encodeURIComponent(p.model.slice(7).replace(/\.4ds$/i, ""))}">Otevřít model ↗</a>` : ""
      }</div>` +
      this.scriptHtml(mission, so);
    this.panel.hidden = false;
    this.wireScript(so);
    this.panel.querySelector<HTMLButtonElement>(".close")!.onclick = () => this.show(mission, null);
    this.panel.querySelector<HTMLButtonElement>('[data-act="fly"]')!.onclick = () => {
      const s = bb.getBoundingSphere(new THREE.Sphere());
      this.onFlyTo?.(s.center, s.radius);
    };
    this.panel.querySelector<HTMLButtonElement>('[data-act="same"]')!.onclick = () => this.onFindSame?.(p.model);
    this.panel.querySelector<HTMLButtonElement>('[data-act="copy"]')!.onclick = () =>
      navigator.clipboard?.writeText(`${f1(pos.x)}, ${f1(pos.y)}, ${f1(pos.z)}`);
  }

  /** objects without geometry (script dummies, sounds, lights…): name, type, position and script */
  showObject(mission: LoadedMission, o: SceneObject, position: THREE.Vector3 | null) {
    this.current = null;
    if (position) {
      this.box.box.setFromCenterAndSize(position, new THREE.Vector3(1.5, 1.5, 1.5));
      this.box.visible = true;
    } else this.box.visible = false;
    const rows: [string, string][] = [
      ["Objekt", esc(o.name)],
      ["Zdroj", "scene2.bin"],
      ["Typ", `${TYPE_NAMES[o.type] ?? o.type}${o.specialType ? ` / ${SPECIAL_NAMES[o.specialType] ?? o.specialType}` : ""}`],
    ];
    if (position) rows.push(["Pozice", `${f1(position.x)}, ${f1(position.y)}, ${f1(-position.z)} <small>(Mafia)</small>`]);
    if (o.parent) rows.push(["Rodič", esc(o.parent.trim())]);
    if (o.model) rows.push(["Model", esc(o.model)]);
    if (o.hidden) rows.push(["Stav", "skrytý"]);
    this.panel.innerHTML =
      `<button class="close" title="Zavřít">×</button><h2>Objekt</h2><table>${rows.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join("")}</table>` +
      (position ? `<div class="actions"><button data-act="fly">Přiletět</button></div>` : "") +
      this.scriptHtml(mission, o);
    this.panel.hidden = false;
    this.wireScript(o);
    this.panel.querySelector<HTMLButtonElement>(".close")!.onclick = () => this.show(mission, null);
    const fly = this.panel.querySelector<HTMLButtonElement>('[data-act="fly"]');
    if (fly && position) fly.onclick = () => this.onFlyTo?.(position, 3);
  }

  private scriptHtml(mission: LoadedMission, o: SceneObject | undefined): string {
    const text = o ? scriptOf(o) : null;
    if (!text) return "";
    let names = this.nameCache.get(mission);
    if (!names) {
      names = new Set(mission.scene2.objects.map((x) => x.name.toLowerCase()));
      for (const n of mission.sceneModel?.frameMatrices.keys() ?? []) names.add(n.toLowerCase());
      this.nameCache.set(mission, names);
    }
    const set = names;
    const lines = text.split(/\r?\n/).length;
    return (
      `<div class="script-head"><h2>Skript <small>${lines} řádků</small></h2>` +
      `<button data-act="script-wide" title="širší panel">⇔</button><button data-act="script-copy">Kopírovat</button></div>` +
      `<pre class="script">${highlightScript(text, (n) => set.has(n.toLowerCase()))}</pre>`
    );
  }
  private readonly nameCache = new WeakMap<LoadedMission, Set<string>>();

  private wireScript(o: SceneObject | undefined) {
    const text = o ? scriptOf(o) : null;
    if (!text) {
      this.panel.classList.remove("wide");
      return;
    }
    this.panel.querySelector<HTMLButtonElement>('[data-act="script-copy"]')!.onclick = () => navigator.clipboard?.writeText(text);
    this.panel.querySelector<HTMLButtonElement>('[data-act="script-wide"]')!.onclick = () => this.panel.classList.toggle("wide");
    for (const a of this.panel.querySelectorAll<HTMLElement>("pre.script [data-obj]")) a.onclick = () => this.onOpenObject?.(a.dataset.obj!);
  }

  clear() {
    this.current = null;
    this.box.visible = false;
    this.panel.hidden = true;
  }

  dispose() {
    this.scene.remove(this.box);
  }
}
