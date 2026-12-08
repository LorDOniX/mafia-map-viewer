import * as THREE from "three";
import { perf } from "./perf.ts";
import { fetchGameFile, loadModel, frameLocalMatrix, type ModelTemplate } from "./assets.ts";
import { PartBatch, type PlacementInfo } from "./batches.ts";
import { MergedChunk, isMergeable, mergeBatches } from "./merge.ts";
import { parseScene2, parseCacheBin, ObjectType, LightType, type Scene2, type SceneObject, type CacheObject } from "../formats/scene2.ts";

export type LayerId = "backdrop" | "scene4ds" | "objects" | "cache";

export interface MissionLayers {
  /** sky box objects (children of "Backdrop sector") – follow the camera */
  backdrop: THREE.Group;
  scene4ds: THREE.Group;
  objects: THREE.Group;
  cache: THREE.Group;
  /** additive glow sprites of lamps etc. */
  glows: THREE.Group;
}

export interface LoadedMission {
  name: string;
  /** Mirrored root (Mafia is left-handed → z flipped) */
  root: THREE.Group;
  layers: MissionLayers;
  scene2: Scene2;
  cache: CacheObject[];
  sceneModel: ModelTemplate | null;
  /** world matrix (mission space) of every scene2 object by name */
  objectMatrices: Map<string, THREE.Matrix4>;
  placements: PlacementInfo[];
  batches: PartBatch[];
  /** global lights (ambient + directional), already added under `root` */
  lights: THREE.Light[];
  /** point / spot lights from scene2 (mission space) – too many for real-time, see LightPool */
  localLights: LocalLight[];
  fog: MissionFog | null;
  bounds: THREE.Box3;
  startPosition: THREE.Vector3 | null;
  info: { placements: number; uniqueModels: number; drawables: number; triangles: number };
  chunks: MergedChunk[];
  /** per-frame update: LOD re-bucketing (throttled internally) */
  update(camera: THREE.Camera, lodScale: number): void;
  /** call after changing PartBatch.hidden flags */
  refreshHidden(): void;
}

export interface LocalLight {
  name: string;
  type: number;
  position: THREE.Vector3; // mission space
  direction: THREE.Vector3;
  color: THREE.Color;
  power: number;
  near: number;
  far: number;
  angle: number;
  sector?: string;
}

/** scene fog: start/end as a fraction of the view distance */
export interface MissionFog {
  color: THREE.Color;
  nearPct: number;
  farPct: number;
}

type Progress = (msg: string, fraction?: number) => void;

function objLocalMatrix(o: SceneObject): THREE.Matrix4 {
  return frameLocalMatrix({
    position: o.position ?? [0, 0, 0],
    rotation: o.rotation ?? [0, 0, 0, 1],
    scale: o.scale ?? [1, 1, 1],
  });
}

export async function loadMission(name: string, progress: Progress): Promise<LoadedMission> {
  const base = `missions/${name}`;
  progress(`Načítám ${base}…`, 0);
  perf.reset();

  const [s2buf, cachebuf] = await Promise.all([fetchGameFile(`${base}/scene2.bin`), fetchGameFile(`${base}/cache.bin`)]);
  if (!s2buf) throw new Error(`${base}/scene2.bin nenalezen`);
  const scene2 = parseScene2(s2buf);
  const cache = cachebuf ? parseCacheBin(cachebuf) : [];
  perf.phase("scene2 + cache.bin");

  const root = new THREE.Group();
  root.name = name;
  root.scale.z = -1; // left-handed → right-handed
  const layers: MissionLayers = {
    backdrop: new THREE.Group(),
    scene4ds: new THREE.Group(),
    objects: new THREE.Group(),
    cache: new THREE.Group(),
    glows: new THREE.Group(),
  };
  layers.glows.name = "glows";
  layers.backdrop.name = "backdrop";
  layers.backdrop.scale.z = -1;
  layers.scene4ds.name = "scene.4ds";
  layers.objects.name = "scene2.bin";
  layers.cache.name = "cache.bin";
  root.add(layers.scene4ds, layers.objects, layers.cache, layers.glows);
  // glow positions per texture → one THREE.Points per texture
  const glowPoints = new Map<THREE.Texture, { size: number; pos: number[] }>();
  const collectGlows = (tpl: ModelTemplate, list: PlacementInfo[]) => {
    const v = new THREE.Vector3();
    for (const g of tpl.glows) {
      let e = glowPoints.get(g.texture);
      if (!e) glowPoints.set(g.texture, (e = { size: g.size, pos: [] }));
      for (const p of list) {
        v.setFromMatrixPosition(g.matrix).applyMatrix4(p.matrix);
        e.pos.push(v.x, v.y, v.z);
      }
    }
  };
  const info = { placements: 0, uniqueModels: 0, drawables: 0, triangles: 0 };
  const placements: PlacementInfo[] = [];
  const batches: PartBatch[] = [];

  const addBatches = (tpl: ModelTemplate, list: PlacementInfo[], target: THREE.Group) => {
    for (const part of tpl.parts) {
      const b = new PartBatch(tpl, part, list);
      batches.push(b);
      for (const m of b.meshes) target.add(m);
      info.drawables += b.meshes.length;
      info.triangles += b.triangles;
    }
  };

  // --- scene.4ds (terrain / city base) ---
  progress("Načítám scene.4ds…", 0.05);
  const sceneTpl = await loadModel(`${base}/scene.4ds`);
  perf.phase("scene.4ds");
  const hidden = new Set(scene2.objects.filter((o) => o.hidden).map((o) => o.name));
  if (sceneTpl) {
    for (const part of sceneTpl.parts) {
      if (hidden.has(part.name)) continue;
      const p: PlacementInfo = { source: "scene.4ds", name: part.name, model: `${base}/scene.4ds`, matrix: new THREE.Matrix4(), index: placements.length };
      placements.push(p);
      const b = new PartBatch(sceneTpl, part, [p]);
      batches.push(b);
      for (const m of b.meshes) layers.scene4ds.add(m);
      info.drawables += b.meshes.length;
      info.triangles += b.triangles;
    }
  }

  // --- resolve scene2 world matrices (parents can be other objects or scene.4ds frames) ---
  const byName = new Map(scene2.objects.map((o) => [o.name, o]));
  const worldCache = new Map<string, THREE.Matrix4>();
  const resolveWorld = (o: SceneObject, depth = 0): THREE.Matrix4 => {
    const cached = worldCache.get(o.name);
    if (cached) return cached;
    let m = objLocalMatrix(o);
    if (o.parent && depth < 32) {
      const p = byName.get(o.parent);
      const pm = p && p !== o ? resolveWorld(p, depth + 1) : sceneTpl?.frameMatrices.get(o.parent);
      if (pm) m = pm.clone().multiply(m);
    }
    worldCache.set(o.name, m);
    return m;
  };
  for (const o of scene2.objects) if (o.name) resolveWorld(o);

  const isBackdrop = (o: SceneObject): boolean => {
    for (let cur: SceneObject | undefined = o, d = 0; cur && d < 32; cur = cur.parent ? byName.get(cur.parent) : undefined, d++) {
      if (cur.parent?.toLowerCase() === "backdrop sector") return true;
    }
    return false;
  };

  // --- collect placements, grouped by model ---
  type Group = { objects: PlacementInfo[]; cache: PlacementInfo[]; backdrop: PlacementInfo[] };
  const groups = new Map<string, Group>();
  const add = (model: string, kind: keyof Group, p: Omit<PlacementInfo, "index">) => {
    let g = groups.get(model);
    if (!g) groups.set(model, (g = { objects: [], cache: [], backdrop: [] }));
    const full = { ...p, index: placements.length };
    placements.push(full);
    g[kind].push(full);
  };
  for (const o of scene2.objects) {
    if (o.type !== ObjectType.Model || !o.model || o.hidden) continue;
    const model = `models/${o.model}`;
    add(model, isBackdrop(o) ? "backdrop" : "objects", {
      source: "scene2.bin",
      name: o.name,
      model,
      matrix: resolveWorld(o),
      type: o.type,
      specialType: o.specialType,
      parent: o.parent,
    });
  }
  for (const c of cache) {
    for (const inst of c.instances) {
      const model = `models/${inst.model}`;
      add(model, "cache", { source: "cache.bin", name: c.name, model, matrix: frameLocalMatrix(inst) });
    }
  }
  info.placements = placements.length;
  info.uniqueModels = groups.size;

  let done = 0;
  await Promise.all(
    [...groups.entries()].map(async ([model, g]) => {
      const tpl = await loadModel(model);
      done++;
      if (done % 20 === 0 || done === groups.size) progress(`Modely ${done}/${groups.size}`, 0.1 + 0.85 * (done / groups.size));
      if (!tpl) return;
      if (g.objects.length) addBatches(tpl, g.objects, layers.objects);
      if (g.cache.length) addBatches(tpl, g.cache, layers.cache);
      if (tpl.glows.length) collectGlows(tpl, [...g.objects, ...g.cache]);
      if (g.backdrop.length) addBatches(tpl, g.backdrop, layers.backdrop);
    }),
  );

  perf.phase("modely + textury");
  const skyMaterials = new Map<THREE.Material, THREE.Material>();
  layers.backdrop.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.renderOrder = -1000;
    mesh.frustumCulled = false;
    // the sky is unlit in the game (its own "backdrop" ambient); lit by the sun every box face had
    // a different brightness → own unlit copies; clamp so linear filtering does not wrap at the edges
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const unlit = mats.map((src) => {
      let m = skyMaterials.get(src);
      if (!m) {
        const l = src as THREE.MeshLambertMaterial;
        let map = l.map;
        if (map) {
          map = map.clone();
          map.wrapS = map.wrapT = THREE.ClampToEdgeWrapping;
          map.needsUpdate = true;
        }
        m = new THREE.MeshBasicMaterial({
          map,
          color: map ? 0xffffff : l.color,
          transparent: l.transparent,
          opacity: l.opacity,
          alphaMap: l.alphaMap,
          alphaTest: l.alphaTest,
          blending: l.blending,
          side: THREE.DoubleSide,
          depthWrite: false,
          depthTest: false,
          fog: false,
        });
        skyMaterials.set(src, m);
      }
      return m;
    });
    mesh.material = Array.isArray(mesh.material) ? unlit : unlit[0];
  });

  // --- lights from scene2 ---
  // Global lights = ambient/directional lights of the "Primary sector" (or without parent).
  // Lights of other sectors (interiors, tunnels) and the sky "backdrop" ambient are ignored here.
  const lights: THREE.Light[] = [];
  const localLights: LocalLight[] = [];
  let fog: MissionFog | null = null;
  const isGlobal = (o: SceneObject) => !o.parent || o.parent.toLowerCase() === "primary sector";
  for (const o of scene2.objects) {
    if (o.type !== ObjectType.Light || !o.light || o.hidden) continue;
    const L = o.light;
    const color = new THREE.Color(L.color[0], L.color[1], L.color[2]);
    const wm = resolveWorld(o);
    switch (L.type) {
      case LightType.Ambient:
        if (o.name.toLowerCase() === "backdrop" || !isGlobal(o)) break;
        lights.push(new THREE.AmbientLight(color, L.power * Math.PI * 0.9));
        break;
      case LightType.Directional: {
        if (!isGlobal(o)) break;
        const dl = new THREE.DirectionalLight(color, L.power * Math.PI * 0.8);
        const dir = new THREE.Vector3(0, 0, 1).transformDirection(wm);
        dl.position.copy(dir.multiplyScalar(-1000));
        lights.push(dl);
        break;
      }
      case LightType.Fog:
        if (!fog && !o.parent) fog = { color, nearPct: L.near / 100, farPct: L.far / 100 };
        break;
      case LightType.Point:
      case LightType.Spot:
      case LightType.PointAmbient:
        localLights.push({
          name: o.name,
          type: L.type,
          position: new THREE.Vector3().setFromMatrixPosition(wm),
          direction: new THREE.Vector3(0, 0, 1).transformDirection(wm),
          color,
          power: L.power,
          near: L.near,
          far: L.far,
          angle: L.angle,
          sector: o.parent,
        });
        break;
    }
  }
  if (!lights.some((l) => l instanceof THREE.AmbientLight)) lights.push(new THREE.AmbientLight(0xffffff, 1.5));
  for (const l of lights) root.add(l);

  for (const [tex, e] of glowPoints) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(e.pos, 3));
    const mat = new THREE.PointsMaterial({
      map: tex,
      size: e.size,
      sizeAttenuation: true,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: true,
    });
    const pts = new THREE.Points(geo, mat);
    pts.name = `glow:${tex.name}`;
    layers.glows.add(pts);
  }

  // merge rarely-used static parts into per-cell chunks (draw call reduction)
  perf.phase("světla, záře");
  progress("Slučuji geometrii…", 0.97);
  await new Promise((r) => setTimeout(r));
  perf.phase("(překreslení UI)");
  const chunks: MergedChunk[] = [];
  const layerOf = (b: PartBatch): THREE.Group | null => {
    const parent = b.meshes[0]?.parent;
    return parent === layers.scene4ds || parent === layers.objects || parent === layers.cache ? (parent as THREE.Group) : null;
  };
  for (const layer of [layers.scene4ds, layers.objects, layers.cache]) {
    const list = batches.filter((b) => isMergeable(b) && layerOf(b) === layer);
    chunks.push(...mergeBatches(list, layer));
  }
  perf.phase("slučování geometrie");
  info.drawables = 0;
  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) info.drawables++;
  });

  // initial LOD state + bounds
  for (const b of batches) b.update(new THREE.Vector3(), 1, true);
  root.updateMatrixWorld(true);
  const bounds = new THREE.Box3();
  if (layers.scene4ds.children.length) bounds.setFromObject(layers.scene4ds);
  else bounds.setFromObject(root);

  // start at the player / first camera if present
  let startPosition: THREE.Vector3 | null = null;
  const start = scene2.objects.find((o) => o.specialType === 2) ?? scene2.objects.find((o) => o.type === ObjectType.Camera);
  if (start) {
    startPosition = new THREE.Vector3().setFromMatrixPosition(resolveWorld(start)).applyMatrix4(root.matrixWorld);
  }

  // LOD updates: only batches with several LODs, spread over frames
  const multi = batches.filter((b) => b.multiLod);
  let cursor = 0;
  let lastScale = 1;
  const camLocal = new THREE.Vector3();
  const update = (camera: THREE.Camera, lodScale: number) => {
    if (!multi.length) return;
    camLocal.setFromMatrixPosition(camera.matrixWorld);
    camLocal.z = -camLocal.z; // three → mission space
    const force = lodScale !== lastScale;
    lastScale = lodScale;
    const perFrame = force ? multi.length : Math.max(16, Math.ceil(multi.length / 8));
    for (let i = 0; i < Math.min(perFrame, multi.length); i++) {
      multi[cursor].update(camLocal, lodScale, force);
      cursor = (cursor + 1) % multi.length;
    }
  };

  const refreshHidden = () => {
    for (const b of batches) b.update(camLocal, lastScale, true);
    for (const c of chunks) c.syncHidden();
  };

  progress("Hotovo", 1);
  return {
    chunks,
    refreshHidden,
    name,
    root,
    layers,
    scene2,
    cache,
    sceneModel: sceneTpl,
    objectMatrices: worldCache,
    placements,
    batches,
    lights,
    localLights,
    fog,
    bounds,
    startPosition,
    info,
    update,
  };
}
