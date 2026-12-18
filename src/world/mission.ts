import { applyLightmaps, removeLightmaps, lightmapsEnabled, placementLightmaps, buildPartLightmaps, averageLight, flatLitLods } from "./lightmaps.ts";
import * as THREE from "three";
import { perf } from "./perf.ts";
import { fetchGameFile, loadModel, frameLocalMatrix, useKeyedEdges, type ModelTemplate, type ModelPart } from "./assets.ts";
import { PartBatch, type PlacementInfo } from "./batches.ts";
import { MergedChunk, isMergeable, mergeBatches } from "./merge.ts";
import type { DoorDef } from "./doors.ts";
import { animatedSceneParts, loadObjectAnim, loopsByItself, type AnimatedDef } from "./animated.ts";
import type { PropDef } from "./props.ts";
import { RandomMorphs } from "./randomMorph.ts";
import { parseRmorf } from "../formats/rmorf.ts";
import { signalColor } from "./signals.ts";
import { parseScene2, parseCacheBin, ObjectType, LightType, type Scene2, type SceneObject, type CacheObject } from "../formats/scene2.ts";
import { scriptOf } from "../formats/script.ts";
import { FrameType } from "../formats/fourds.ts";

/** clock hand frames (rucky.4ds, xhodiny 4.4ds, 9hodinky.4ds) */
export const CLOCK_HAND = /^(mala|velka|sekundova)$/i;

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
  /** overall global light level in game (gamma) units, 0 = black night … 1 = full day */
  daylight: number;
  /** the global lights in game (gamma) units, for the time-of-day slider */
  globalLight: { ambient: number[]; ambientLight: THREE.AmbientLight; directionals: { color: number[]; light: THREE.DirectionalLight }[] };
  bounds: THREE.Box3;
  startPosition: THREE.Vector3 | null;
  info: { placements: number; uniqueModels: number; drawables: number; triangles: number };
  chunks: MergedChunk[];
  /** characters placed in scene2 (rendered animated by main, not batched) */
  /** characters (skinned human models); `script` = their own mission script (special type 27) */
  people: { tpl: ModelTemplate; placement: PlacementInfo; script: string | null }[];
  /** skinned models that are not people (the pump attendant's hose) – animated by pumps.ts */
  skinnedProps: { tpl: ModelTemplate; placement: PlacementInfo }[];
  /** traffic lights (semafor.4ds): their RED / ORANGE / GREEN lamps are switched by signals.ts */
  signals: { tpl: ModelTemplate; placement: PlacementInfo }[];
  /** doors (special type 6) and drawbridge leaves (20) that are frames of scene.4ds – animated by doors.ts */
  doors: DoorDef[];
  /** trams / elevated trains (special type 8) – moved along the rails by transit.ts, not batched */
  vehicles: { tpl: ModelTemplate; placement: PlacementInfo }[];
  /** clocks with hands, planes (special 22), railway wagons (special 30) – animated by movers.ts */
  movers: { tpl: ModelTemplate; placement: PlacementInfo; kind: "clock" | "plane" | "wagon" }[];
  /** models with their own looping .5ds and the scene.5ds frames – played by animated.ts */
  animated: AnimatedDef[];
  /** loose physical props (special 35: crates, railings, mailboxes) – props.ts */
  props: PropDef[];
  /** laundry, flags, harbour water the game morphs by itself (rmorf.bin) */
  randomMorphs: RandomMorphs | null;
  /** music files (sounds/music/*.ogg, lower case) that the mission scripts start with stream_create */
  scriptMusic: string[];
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

const srgbToLinear = (c: number) => (c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4));
/** game colours are gamma-space (sRGB) values */
const gameColor = (c: ArrayLike<number>) => new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);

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

  const [s2buf, cachebuf, rmorfBuf] = await Promise.all([fetchGameFile(`${base}/scene2.bin`), fetchGameFile(`${base}/cache.bin`), fetchGameFile(`${base}/rmorf.bin`)]);
  if (!s2buf) throw new Error(`${base}/scene2.bin nenalezen`);
  const scene2 = parseScene2(s2buf);
  const scriptMusic = findScriptMusic(s2buf);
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
      if (signalColor(tpl, g.frameIndex)) continue; // traffic light lamps are switched by signals.ts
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
  const people: LoadedMission["people"] = [];
  const skinnedProps: LoadedMission["skinnedProps"] = [];
  const vehicles: LoadedMission["vehicles"] = [];
  const movers: LoadedMission["movers"] = [];
  const animated: AnimatedDef[] = [];
  const props: PropDef[] = [];
  const specialData = new Map(scene2.objects.filter((o) => o.specialType === 35).map((o) => [o.name, o.specialData ?? null]));
  const actorScripts = new Map(scene2.objects.filter((o) => o.specialType === 27).map((o) => [o.name, scriptOf(o)]));
  const signals: LoadedMission["signals"] = [];

  // lightmaps of single placed models ("<object>.<frame>" in scene2): these parts get their own batch per placement
  const objectLightmaps = lightmapsEnabled() ? placementLightmaps(scene2) : new Map<string, Map<string, Uint8Array>>();
  const pendingLightmaps: { tpl: ModelTemplate; part: ModelPart; placement: PlacementInfo; data: Uint8Array; name: string; target: THREE.Group }[] = [];
  const addPartBatch = (tpl: ModelTemplate, part: ModelPart, list: PlacementInfo[], target: THREE.Group) => {
    const b = new PartBatch(tpl, part, list);
    batches.push(b);
    for (const m of b.meshes) target.add(m);
    info.drawables += b.meshes.length;
    info.triangles += b.triangles;
  };
  const addBatches = (tpl: ModelTemplate, list: PlacementInfo[], target: THREE.Group) => {
    const partNames = new Set(tpl.parts.map((p) => p.name));
    // placements whose lightmaps name frames this model does not have (a mod replaced the model): average light
    const flatLight = new Map<PlacementInfo, [number, number, number]>();
    for (const p of list) {
      const frames = p.source === "scene2.bin" ? objectLightmaps.get(p.name) : undefined;
      if (!frames || [...frames.keys()].some((n) => partNames.has(n))) continue;
      const light = averageLight([...frames.values()]);
      if (light) flatLight.set(p, light);
    }
    for (const part of tpl.parts) {
      if (signalColor(tpl, part.frame.index)) continue; // traffic light lamps: signals.ts
      const shared = list.filter((p) => {
        const data = p.source === "scene2.bin" ? objectLightmaps.get(p.name)?.get(part.name) : undefined;
        if (data) {
          pendingLightmaps.push({ tpl, part, placement: p, data, name: `${p.name}.${part.name}`, target });
          return false;
        }
        const light = flatLight.get(p);
        const lods = light && flatLitLods(part, light);
        if (!lods) return true;
        addPartBatch(tpl, { ...part, lods, baseLods: part.lods }, [p], target);
        return false;
      });
      if (shared.length) addPartBatch(tpl, part, shared, target);
    }
  };

  // --- scene.4ds (terrain / city base) ---
  progress("Načítám scene.4ds…", 0.05);
  const sceneTpl = await loadModel(`${base}/scene.4ds`);
  // interior sectors of scene.4ds (frames of type Sector) and what lies in them (frame children, scene2
  // objects parented there) – sectors.ts hides interiors nobody can see
  const sceneFrames = new Map((sceneTpl?.raw.frames ?? []).map((f) => [f.index, f]));
  const frameByName = new Map((sceneTpl?.raw.frames ?? []).map((f) => [f.name.toLowerCase(), f]));
  const sectorOfFrame = (name: string): string | undefined => {
    for (let f = frameByName.get(name.trim().toLowerCase()), d = 0; f && d < 64; f = sceneFrames.get(f.parentId), d++) if (f.type === FrameType.Sector) return f.name.toLowerCase();
    return undefined;
  };
  if (sceneTpl) {
    if (lightmapsEnabled()) perf.time("lightmapy", () => applyLightmaps(sceneTpl, scene2));
    else removeLightmaps(sceneTpl);
  }
  perf.phase("scene.4ds");
  const hidden = new Set(scene2.objects.filter((o) => o.hidden).map((o) => o.name));
  const doors: DoorDef[] = [];
  if (sceneTpl) {
    // doors: the door frame and everything below it (handles, glass) swing together
    const doorData = new Map<string, Uint8Array>();
    const kinds = new Map<string, DoorDef["kind"]>();
    for (const o of scene2.objects) {
      // 6 = door, 20 = drawbridge leaf (no data)
      if (o.specialType === 6 && o.specialData) doorData.set(o.name.toLowerCase(), o.specialData);
      else if (o.specialType === 20) doorData.set(o.name.toLowerCase(), new Uint8Array(0));
      else continue;
      kinds.set(o.name.toLowerCase(), o.specialType === 20 ? "bridge" : "door");
    }
    // a drawbridge object names only its first leaf (LLsklap01) – the other leaves (LLsklap02) go with it
    for (const [n, kind] of [...kinds]) {
      if (kind !== "bridge") continue;
      const prefix = n.replace(/\d+$/, "");
      for (const f of sceneTpl.raw.frames) {
        const fl = f.name.toLowerCase();
        if (!doorData.has(fl) && fl.startsWith(prefix) && /^\d+$/.test(fl.slice(prefix.length))) {
          doorData.set(fl, new Uint8Array(0));
          kinds.set(fl, "bridge");
        }
      }
    }
    const byIndex = new Map(sceneTpl.raw.frames.map((f) => [f.index, f]));
    const doorOf = (f: { parentId: number; name: string } | undefined): string | null => {
      for (let guard = 0; f && guard < 32; guard++) {
        if (doorData.has(f.name.toLowerCase())) return f.name;
        f = f.parentId ? byIndex.get(f.parentId) : undefined;
      }
      return null;
    };
    const doorParts = new Map<string, ModelPart[]>();
    for (const part of sceneTpl.parts) {
      const door = doorData.size ? doorOf(part.frame) : null;
      if (!door || hidden.has(part.name)) continue;
      let list = doorParts.get(door);
      if (!list) doorParts.set(door, (list = []));
      list.push(part);
    }
    for (const [name, parts] of doorParts) {
      const frame = sceneTpl.frameMatrices.get(name);
      if (frame) doors.push({ name, frame, parts, data: doorData.get(name.toLowerCase())!, kind: kinds.get(name.toLowerCase()) ?? "door" });
    }
    const inDoor = new Set(doors.flatMap((d) => d.parts));
    // frames the mission's scene.5ds moves (the steamer's paddle wheel) leave the static batches too
    const sceneAnim = await loadObjectAnim(`${base}/scene.5ds`);
    if (sceneAnim && loopsByItself(sceneAnim)) {
      const parts = animatedSceneParts(sceneTpl, sceneAnim).filter((p) => !inDoor.has(p) && !hidden.has(p.name));
      if (parts.length) {
        animated.push({ tpl: sceneTpl, placement: null, parts, anim: sceneAnim });
        for (const p of parts) inDoor.add(p);
      }
    }
    for (const part of sceneTpl.parts) {
      if (hidden.has(part.name) || inDoor.has(part)) continue;
      const p: PlacementInfo = { source: "scene.4ds", name: part.name, model: `${base}/scene.4ds`, matrix: new THREE.Matrix4(), index: placements.length, sector: sectorOfFrame(part.frame.name) };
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
      const pn = o.parent.trim(); // some names carry a trailing tab
      const p = byName.get(o.parent) ?? byName.get(pn);
      const frame = sceneTpl?.frameMatrices.get(o.parent) ?? sceneTpl?.frameMatrices.get(pn);
      // a scene2 entry of type 0 only patches a scene.4ds frame (lightmap, hiding …) – the frame is the parent
      const pm = p && p !== o && !(p.type === 0 && frame) ? resolveWorld(p, depth + 1) : frame;
      if (pm) m = pm.clone().multiply(m);
    }
    worldCache.set(o.name, m);
    return m;
  };
  for (const o of scene2.objects) if (o.name) resolveWorld(o);

  /** interior sector of a scene2 object: up its parents (scene2 objects, then scene.4ds frames) */
  const sectorOfObject = (o: SceneObject): string | undefined => {
    for (let cur: SceneObject | undefined = o, d = 0; cur?.parent && d < 32; d++) {
      const pn = cur.parent.trim();
      const next: SceneObject | undefined = byName.get(cur.parent) ?? byName.get(pn);
      if (next && next !== cur && !(next.type === 0 && frameByName.has(pn.toLowerCase()))) cur = next;
      else return sectorOfFrame(pn);
    }
    return undefined;
  };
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
      sector: sectorOfObject(o),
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
      const anim = tpl.raw.hasAnimation ? await loadObjectAnim(model.replace(/\.4ds$/i, ".5ds")) : null;
      if (anim) {
        // own looping animation (windmills, flames, waves…) → animated.ts draws these placements
        const take = (list: PlacementInfo[]) =>
          list.filter((p) => {
            if (p.specialType === 22 || p.specialType === 30 || tpl.skin) return true; // planes, wagons, people stay
            animated.push({ tpl, placement: p, parts: tpl.parts, anim });
            return false;
          });
        g.objects = take(g.objects);
        g.cache = take(g.cache);
      }
      if (g.objects.length) {
        const still = g.objects.filter((p) => {
          if (tpl.skin?.human) people.push({ tpl, placement: p, script: actorScripts.get(p.name) ?? null });
          else if (tpl.skin) skinnedProps.push({ tpl, placement: p });
          else if (p.specialType === 8) vehicles.push({ tpl, placement: p });
          else if (p.specialType === 22) movers.push({ tpl, placement: p, kind: "plane" });
          else if (p.specialType === 30) movers.push({ tpl, placement: p, kind: "wagon" });
          else if (p.specialType === 35) props.push({ tpl, placement: p, data: specialData.get(p.name) ?? null });
          else if (tpl.parts.some((x) => CLOCK_HAND.test(x.name))) movers.push({ tpl, placement: p, kind: "clock" });
          else return true;
          return false;
        });
        if (still.length) addBatches(tpl, still, layers.objects);
        if (tpl.glows.length) collectGlows(tpl, still);
        if (tpl.parts.some((p) => signalColor(tpl, p.frame.index))) for (const p of still) signals.push({ tpl, placement: p });
      }
      if (g.cache.length) addBatches(tpl, g.cache, layers.cache);
      if (tpl.glows.length) collectGlows(tpl, g.cache);
      if (g.cache.length && tpl.parts.some((p) => signalColor(tpl, p.frame.index))) for (const p of g.cache) signals.push({ tpl, placement: p });
      if (g.backdrop.length) addBatches(tpl, g.backdrop, layers.backdrop);
    }),
  );

  perf.phase("modely + textury");
  if (pendingLightmaps.length) {
    const built = perf.time("lightmapy modelů", () => buildPartLightmaps(pendingLightmaps));
    pendingLightmaps.forEach((it, i) => {
      const lods = built[i];
      addPartBatch(it.tpl, lods ? { ...it.part, lods, baseLods: it.part.lods } : it.part, [it.placement], it.target);
    });
  }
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
        if (l.userData.keyedEdges) useKeyedEdges(m);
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
  // The game lights in gamma space with D3D fixed function: texel × (Σ ambient + Σ diffuse·N·L).
  // three lights in linear space, so a raw game colour (0.36 at night) would look ~0.63 bright.
  // Convert the gamma-space sums: ambient → lin(A), each directional → lin(A + D) − lin(A), so a
  // face turned to the light gets exactly the game's brightness.
  const ambientSum = [0, 0, 0];
  const directionals: { color: number[]; dir: THREE.Vector3 }[] = [];
  for (const o of scene2.objects) {
    if (o.type !== ObjectType.Light || !o.light || o.hidden) continue;
    const L = o.light;
    const wm = resolveWorld(o);
    switch (L.type) {
      case LightType.Ambient:
        if (o.name.toLowerCase() === "backdrop" || !isGlobal(o)) break;
        for (let i = 0; i < 3; i++) ambientSum[i] += L.color[i] * L.power;
        break;
      case LightType.Directional:
        if (!isGlobal(o)) break;
        directionals.push({
          color: L.color.map((c) => c * L.power),
          dir: new THREE.Vector3(0, 0, 1).transformDirection(wm),
        });
        break;
      case LightType.Fog:
        if (!fog && !o.parent) fog = { color: gameColor(L.color), nearPct: L.near / 100, farPct: L.far / 100 };
        break;
      case LightType.Point:
      case LightType.Spot:
      case LightType.PointAmbient:
        localLights.push({
          name: o.name,
          type: L.type,
          position: new THREE.Vector3().setFromMatrixPosition(wm),
          direction: new THREE.Vector3(0, 0, 1).transformDirection(wm),
          color: gameColor(L.color),
          power: L.power,
          near: L.near,
          far: L.far,
          angle: L.angle,
          sector: o.parent,
        });
        break;
    }
  }
  const hasGlobal = directionals.length > 0 || ambientSum.some((c) => c > 0);
  if (!hasGlobal) ambientSum.fill(0.75); // missions without lights (rare): neutral grey
  const lin = (c: number) => srgbToLinear(Math.min(1, Math.max(0, c)));
  const ambientLin = ambientSum.map(lin);
  const ambientLight = new THREE.AmbientLight(new THREE.Color(...(ambientLin as [number, number, number])), Math.PI);
  lights.push(ambientLight);
  const globalLight: LoadedMission["globalLight"] = { ambient: [...ambientSum], ambientLight, directionals: [] };
  for (const d of directionals) {
    const c = d.color.map((v, i) => Math.max(0, lin(ambientSum[i] + v) - ambientLin[i])) as [number, number, number];
    const dl = new THREE.DirectionalLight(new THREE.Color(...c), Math.PI);
    dl.position.copy(d.dir.multiplyScalar(-1000));
    lights.push(dl);
    globalLight.directionals.push({ color: d.color, light: dl });
  }
  // brightness of the scene (gamma, 0..1) for the night look: lamp glows, window lights, sky
  const daylight = Math.min(1, (ambientSum[0] + ambientSum[1] + ambientSum[2]) / 3 + Math.max(0, ...directionals.map((d) => (d.color[0] + d.color[1] + d.color[2]) / 3)));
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
  // objects the game morphs by itself (rmorf.bin) keep their own meshes
  const randomMorphs = rmorfBuf ? new RandomMorphs(batches, parseRmorf(rmorfBuf)) : null;
  for (const layer of [layers.scene4ds, layers.objects, layers.cache]) {
    const list = batches.filter((b) => isMergeable(b) && layerOf(b) === layer && !randomMorphs?.has(b));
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
    people,
    skinnedProps,
    vehicles,
    movers,
    animated,
    props,
    randomMorphs,
    scriptMusic,
    doors,
    signals,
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
    daylight,
    globalLight,
    bounds,
    startPosition,
    info,
    update,
  };
}

/** `stream_create n, "sounds\\music\\x.ogg"` in the mission scripts → ["x.ogg", …] (only .ogg – the game ships no .mp3) */
function findScriptMusic(buf: ArrayBuffer): string[] {
  const text = new TextDecoder("latin1").decode(buf);
  const found = new Set<string>();
  for (const m of text.matchAll(/stream_create\s+\d+\s*,\s*"sounds[\\/]music[\\/]([^"\\/]+\.ogg)"/gi)) found.add(m[1].toLowerCase());
  return [...found];
}
