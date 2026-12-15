import * as THREE from "three";
import { FlyControls } from "./controls/fly.ts";
import { Walker } from "./controls/walk.ts";
import { Driver } from "./controls/drive.ts";
import { CollisionWorld } from "./world/collision.ts";
import { loadMission, type LoadedMission } from "./world/mission.ts";
import { MissionSounds } from "./world/sounds.ts";
import { MissionMusic } from "./world/music.ts";
import { Rain } from "./world/rain.ts";
import { Transit } from "./world/transit.ts";
import { Doors } from "./world/doors.ts";
import { SignalLamps } from "./world/signals.ts";
import { stats as assetStats, updateAnimatedTextures, setTextureSupport, loadModel } from "./world/assets.ts";
import { Inspector } from "./ui/inspector.ts";
import { LightPool } from "./world/lightpool.ts";
import { Minimap } from "./ui/minimap.ts";
import { DebugLayers, DEBUG_LAYERS } from "./world/debugLayers.ts";
import { AmbientLife } from "./world/ambient.ts";
import { lightmapsEnabled, setLightmapsEnabled } from "./world/lightmaps.ts";
import { spawnScenePeople, type Character } from "./world/characters.ts";
import { perf } from "./world/perf.ts";
import { compareMissions, diffPins, DIFF_COLORS, type DiffEntry, type DiffKind } from "./world/compare.ts";
import { MissionSearch, CATEGORIES, type SearchItem } from "./ui/search.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- renderer / scene ----------
const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
$("app").appendChild(renderer.domElement);
const bakedWanted = localStorage.getItem("useBaked") !== "0";
const bakedOn = setTextureSupport(renderer, bakedWanted);

const SKY = new THREE.Color(0x9fb4c8);
let fogNearPct = 0.35;
let fogFarPct = 1;
const scene = new THREE.Scene();
// the sky box is drawn in its own pass first, so nothing of it (e.g. the sun sprite, which is
// transparent and would otherwise be sorted after the buildings) can show through the city
const skyScene = new THREE.Scene();
skyScene.background = SKY;
scene.fog = new THREE.Fog(SKY, 200, 1500);

const camera = new THREE.PerspectiveCamera(65, window.innerWidth / window.innerHeight, 0.3, 1500);
camera.position.set(0, 50, 0);
const controls = new FlyControls(camera, renderer.domElement);

// default lighting (replaced by mission lights when available)
const defaultLights = new THREE.Group();
defaultLights.add(new THREE.HemisphereLight(0xffffff, 0x555555, 2.2));
const sun = new THREE.DirectionalLight(0xffffff, 1.4);
sun.position.set(300, 600, 200);
defaultLights.add(sun);
scene.add(defaultLights);

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// ---------- UI ----------
const useBakedInput = $<HTMLInputElement>("useBaked");
useBakedInput.checked = bakedOn;
if (bakedWanted && !bakedOn) useBakedInput.title = "GPU nepodporuje S3TC/sRGB – používají se BMP";
useBakedInput.addEventListener("change", () => {
  localStorage.setItem("useBaked", useBakedInput.checked ? "1" : "0");
  location.reload();
});
let measureFirstFrame = false;
const missionSelect = $<HTMLSelectElement>("mission");
const farInput = $<HTMLInputElement>("far");
const status = $("status");
const statsEl = $("stats");

function applyFar() {
  const far = Number(farInput.value);
  $("farValue").textContent = `${far} m`;
  camera.far = far;
  camera.updateProjectionMatrix();
  if (scene.fog instanceof THREE.Fog) {
    scene.fog.near = far * fogNearPct;
    scene.fog.far = far * fogFarPct;
    scene.fog.color.copy(SKY);
  }
}
farInput.addEventListener("input", applyFar);
applyFar();

$<HTMLInputElement>("fog").addEventListener("change", (e) => {
  scene.fog = (e.target as HTMLInputElement).checked ? new THREE.Fog(SKY, 0, 1) : null;
  applyFar();
});

const mouseLock = $<HTMLInputElement>("mouselock");
mouseLock.checked = localStorage.getItem("mouselock") === "1";
controls.setPointerLockMode(mouseLock.checked);
mouseLock.addEventListener("change", () => {
  controls.setPointerLockMode(mouseLock.checked);
  localStorage.setItem("mouselock", mouseLock.checked ? "1" : "0");
  mouseLock.blur(); // keep WASD going to the scene
});
// L toggles the lock mode from the keyboard
window.addEventListener("keydown", (e) => {
  if (e.code !== "KeyL" || (e.target as HTMLElement)?.tagName === "INPUT") return;
  mouseLock.checked = !mouseLock.checked;
  mouseLock.dispatchEvent(new Event("change"));
  if (mouseLock.checked) renderer.domElement.requestPointerLock();
});

let current: LoadedMission | null = null;

// ---------- walking (collision from tree.klz) ----------
let walker: Walker | null = null;
const collisionCache = new WeakMap<LoadedMission, Promise<CollisionWorld | null>>();
const walkBtn = $<HTMLButtonElement>("walkBtn");
function stopWalking() {
  walker = null;
  walkBtn.classList.remove("on");
  walkBtn.textContent = "Chodit po mapě (F)";
  $("walkHint").hidden = true;
}
function collisionFor(m: LoadedMission): Promise<CollisionWorld | null> {
  let p = collisionCache.get(m);
  if (!p) collisionCache.set(m, (p = CollisionWorld.build(m)));
  return p;
}
async function startWalking(from?: THREE.Vector3) {
  const m = current;
  if (!m) return;
  walkBtn.textContent = "načítám kolize…";
  const world = await collisionFor(m);
  if (current !== m) return;
  if (!world) {
    stopWalking();
    status.textContent = "Mise nemá kolize (tree.klz), chodit nejde.";
    return;
  }
  flight = null;
  if (from) camera.position.copy(from);
  const w = new Walker(world, camera, controls.keys);
  if (!w.hasGroundBelow()) {
    stopWalking();
    status.textContent = "Pod kamerou není žádná zem – přeleť nad město a zkus to znovu.";
    return;
  }
  walker = w;
  walkBtn.classList.add("on");
  walkBtn.textContent = "Zpět k létání (F)";
  $("walkHint").hidden = false;
}
function toggleWalking() {
  if (driver) {
    void exitCar();
    return;
  }
  if (walker) stopWalking();
  else {
    // mouse look without holding a button feels natural when walking
    if (!mouseLock.checked) {
      mouseLock.checked = true;
      mouseLock.dispatchEvent(new Event("change"));
    }
    renderer.domElement.requestPointerLock();
    void startWalking();
  }
}
walkBtn.addEventListener("click", () => {
  walkBtn.blur();
  toggleWalking();
});
window.addEventListener("keydown", (e) => {
  const tag = (e.target as HTMLElement)?.tagName;
  if (e.code === "KeyF" && tag !== "INPUT" && tag !== "SELECT") toggleWalking();
});

// ---------- driving (V) ----------
let driver: Driver | null = null; // the car being driven
let parked: Driver | null = null; // the car left standing after getting out
const driveBtn = $<HTMLButtonElement>("driveBtn");
const carSelect = $<HTMLSelectElement>("carModel");
const driveHint = $("driveHint");
const driveSpeed = $("driveSpeed");
let allCarModels: string[] = [];
void fetch("/game-api/models")
  .then((r) => (r.ok ? r.json() : []))
  .then((list: [string, number][]) => {
    allCarModels = list.map(([n]) => n).filter((n) => /00\.4ds$/.test(n));
    fillCarModels();
  })
  .catch(() => {});
/** the mission's own traffic cars, otherwise every "<name>00.4ds" model */
function fillCarModels() {
  const own = ambient?.defs.cars.map((c) => c.model.replace(/^models\//, "")) ?? [];
  const list = own.length ? own : allCarModels;
  const keep = localStorage.getItem("carModel") ?? carSelect.value;
  carSelect.replaceChildren(...list.map((f) => new Option(f.replace(/00\.4ds$/, ""), `models/${f}`)));
  if ([...carSelect.options].some((o) => o.value === keep)) carSelect.value = keep;
}
carSelect.addEventListener("change", () => {
  localStorage.setItem("carModel", carSelect.value);
  carSelect.blur();
});
function updateDriveUi() {
  driveBtn.classList.toggle("on", !!driver);
  driveBtn.textContent = driver ? "Vystoupit (V)" : "Řídit auto (V)";
  driveBtn.title = parked
    ? "Do 10 m od zaparkovaného auta do něj nastoupíš, jinak se objeví nové (V)"
    : "Auto se objeví před tebou (při chůzi) nebo na zemi pod kamerou (V)";
  driveHint.hidden = driveSpeed.hidden = !driver;
}
function disposeCars() {
  driver?.dispose();
  parked?.dispose();
  driver = parked = null;
  if (ambient) ambient.obstacles = [];
  updateDriveUi();
}
async function startDriving() {
  const m = current;
  if (!m || driver) return;
  driveBtn.textContent = "načítám…";
  const world = await collisionFor(m);
  if (current !== m) return;
  if (!world) {
    updateDriveUi();
    status.textContent = "Mise nemá kolize (tree.klz), řídit nejde.";
    return;
  }
  const fwd = camera.getWorldDirection(new THREE.Vector3()).setY(0);
  if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1);
  fwd.normalize();
  const heading = Math.atan2(fwd.x, fwd.z);
  const me = walker ? walker.pos.clone() : camera.position.clone();
  let d: Driver | null = null;
  if (parked && parked.pos.distanceTo(me) < 10) {
    d = parked; // get back into the parked car
    parked = null;
  } else {
    const tpl = await loadModel(carSelect.value || "models/taxi00.4ds");
    if (current !== m) return;
    if (!tpl) {
      updateDriveUi();
      status.textContent = `Model ${carSelect.value} se nepodařilo načíst.`;
      return;
    }
    d = new Driver(world, tpl, m.root, camera, controls);
    // walking: the car appears a few metres ahead; flying: on the ground below the camera
    const at = walker ? me.clone().addScaledVector(fwd, 4 + d.length / 2) : me;
    if (!d.place(at.x, walker ? me.y + 1 : at.y, at.z, heading)) {
      d.dispose();
      updateDriveUi();
      status.textContent = "Pod kamerou není žádná zem – přeleť nad silnici a zkus to znovu.";
      return;
    }
    parked?.dispose();
    parked = null;
  }
  d.onCrash = (impact) => {
    if (impact > 6) status.textContent = `Bum! (${(impact * 3.6).toFixed(0)} km/h)`;
  };
  if (walker) stopWalking();
  flight = null;
  driver = d;
  controls.setAngles(Math.atan2(-Math.sin(d.heading), -Math.cos(d.heading)), -0.18);
  if (!mouseLock.checked) {
    mouseLock.checked = true;
    mouseLock.dispatchEvent(new Event("change"));
  }
  renderer.domElement.requestPointerLock();
  updateDriveUi();
}
async function exitCar() {
  if (!driver) return;
  const d = driver;
  driver = null;
  d.speed = 0;
  parked = d;
  updateDriveUi();
  // out on the left side, then walk on
  const p = d.exitPoint();
  camera.position.set(p.x, p.y + 1.7 + 0.3, p.z);
  await startWalking(camera.position.clone());
}
driveBtn.addEventListener("click", () => {
  driveBtn.blur();
  if (driver) void exitCar();
  else void startDriving();
});
window.addEventListener("keydown", (e) => {
  const tag = (e.target as HTMLElement)?.tagName;
  if (e.code !== "KeyV" || tag === "INPUT" || tag === "SELECT") return;
  if (driver) void exitCar();
  else void startDriving();
});

const lightPool = new LightPool(16);
const lampsInput = $<HTMLInputElement>("lamps");
lampsInput.addEventListener("change", () => (lightPool.group.visible = lampsInput.checked));

// ---------- LOD ----------
const lodInput = $<HTMLInputElement>("lod");
let lodScale = 1;
const applyLod = () => {
  lodScale = Number(lodInput.value);
  $("lodValue").textContent = `×${lodScale}`;
};
lodInput.addEventListener("input", applyLod);
applyLod();

// ---------- minimap (M) ----------
const minimap = new Minimap($("minimap"));
const groundAt = (x: number, z: number): number | null => {
  if (!current) return null;
  const rc = new THREE.Raycaster(new THREE.Vector3(x, 2000, z), new THREE.Vector3(0, -1, 0));
  const hit = rc.intersectObjects([current.layers.scene4ds, current.layers.cache], true)[0];
  return hit ? hit.point.y : null;
};
minimap.onTeleport = (x, z) => {
  const g = groundAt(x, z);
  camera.position.set(x, (g ?? camera.position.y) + 3, z);
  if (walker) void startWalking(camera.position.clone());
};
window.addEventListener("keydown", (e) => {
  if (e.code === "KeyM" && (e.target as HTMLElement)?.tagName !== "INPUT") minimap.toggleBig();
});

// ---------- invisible data (check.bin, road.bin, tree.klz, sectors, markers) ----------
let debug: DebugLayers | null = null;
const debugStatus = $("debugStatus");
for (const [id, label] of DEBUG_LAYERS) {
  const l = document.createElement("label");
  l.innerHTML = `<input type="checkbox" data-debug="${id}" /> `;
  l.append(label);
  $("debugLayers").append(l);
  l.querySelector("input")!.addEventListener("change", async (e) => {
    if (!debug) return;
    const on = (e.target as HTMLInputElement).checked;
    debugStatus.textContent = on ? "načítám…" : "";
    const msg = await debug.setVisible(id, on);
    if (on) debugStatus.textContent = msg ?? "";
  });
}

// ---------- ambient life (pedestrians + traffic snapshot) ----------
let ambient: AmbientLife | null = null;
let scenePeople: Character[] = [];
const ambientStatus = $("ambientStatus");
const describeAmbient = () => {
  if (!ambient) return "";
  const { pedestrians, cars } = ambient.defs;
  const trams = transit?.count ? ` Po kolejích jezdí ${transit.count} tramvají a vlaků nadzemky.` : "";
  const sig = lamps?.traffic?.count ? ` ${lamps.traffic.count} křižovatek má semafory (${lamps.count} sloupů).` : "";
  return `Mise má ${pedestrians.length} typů chodců a ${cars.length} typů aut.${trams}${sig}`;
};
$("ambientSpawn").addEventListener("click", async () => {
  if (!ambient || !current) return;
  ambientStatus.textContent = "rozmisťuji…";
  const local = current.root.worldToLocal(camera.position.clone());
  ambientStatus.textContent = await ambient.spawn(local, 250, 80, 30);
});
const bridgesBtn = $<HTMLButtonElement>("bridges");
bridgesBtn.addEventListener("click", () => {
  if (!doors) return;
  doors.setBridges(!doors.bridgesRaised);
  bridgesBtn.textContent = doors.bridgesRaised ? "Spustit mosty" : "Zvednout mosty";
});
$("ambientClear").addEventListener("click", () => {
  ambient?.clear();
  ambientStatus.textContent = describeAmbient();
});

// ---------- mission comparison ----------
const cmpSelect = $<HTMLSelectElement>("cmpMission");
const cmpOnly = $<HTMLInputElement>("cmpOnly");
let diff: { entries: DiffEntry[]; pins: THREE.Group } | null = null;
const KIND_LABEL: Record<DiffKind, string> = { added: "jen tady", removed: "jen v druhé", changed: "změněno" };
const dot = (k: DiffKind) => `<i style="background:#${DIFF_COLORS[k].toString(16).padStart(6, "0")}"></i>`;
function clearDiff() {
  diff?.pins.removeFromParent();
  if (diff && search) search.isolate(null);
  diff = null;
  $("cmpSummary").textContent = "";
  $("cmpList").innerHTML = "";
}
function applyDiffIsolate() {
  if (!search || !diff) return;
  if (!cmpOnly.checked) return search.isolate(null);
  // keep the terrain (scene.4ds) for orientation, hide every unchanged object/building
  const keep = new Set(diff.entries.flatMap((e) => (e.placement ? [e.placement] : [])));
  for (const p of current!.placements) if (p.source === "scene.4ds") keep.add(p);
  search.isolate(keep);
}
$("cmpRun").addEventListener("click", async () => {
  if (!current || !cmpSelect.value) return;
  const m = current;
  clearDiff();
  $("cmpSummary").textContent = "porovnávám…";
  try {
    const entries = await compareMissions(m, cmpSelect.value);
    if (current !== m) return;
    const pins = diffPins(entries);
    m.root.add(pins);
    diff = { entries, pins };
    const count = (k: DiffKind) => entries.filter((e) => e.kind === k).length;
    $("cmpSummary").innerHTML =
      (["added", "removed", "changed"] as DiffKind[]).map((k) => `${dot(k)}${KIND_LABEL[k]}: ${count(k)}`).join("<br>") +
      `<br>(scene2.bin objekty a cache.bin budovy; scene.4ds se neporovnává)`;
    const ul = $("cmpList");
    for (const e of entries.slice(0, 400)) {
      const li = document.createElement("li");
      li.innerHTML = `<b>${dot(e.kind)}</b><span></span>`;
      li.querySelector("b")!.append(e.name);
      li.querySelector("span")!.textContent = e.detail;
      li.title = `${KIND_LABEL[e.kind]} · ${e.source} · ${e.detail}`;
      li.onclick = () => {
        const world = e.local.clone().applyMatrix4(m.root.matrixWorld);
        focusItem({ label: e.name, detail: e.detail, category: "other", position: world, placement: e.placement });
      };
      ul.append(li);
    }
    minimap.setMarkers(entries.map((e) => e.local.clone().applyMatrix4(m.root.matrixWorld)));
    applyDiffIsolate();
  } catch (err) {
    $("cmpSummary").textContent = `Chyba: ${(err as Error).message}`;
  }
});
cmpOnly.addEventListener("change", applyDiffIsolate);

// ---------- search & filters ----------
const qInput = $<HTMLInputElement>("q");
const catSelect = $<HTMLSelectElement>("cat");
const isolateInput = $<HTMLInputElement>("isolate");
for (const [id, label] of CATEGORIES) catSelect.add(new Option(label, id));
let search: MissionSearch | null = null;
let isolated = false;
function runSearch() {
  if (!search) return;
  const active = qInput.value.trim() !== "" || catSelect.value !== "all";
  const results = active ? search.query(qInput.value, catSelect.value) : [];
  $("resultCount").textContent = active ? `${results.length} nalezeno` : "";
  const ul = $("results");
  ul.innerHTML = "";
  for (const r of results.slice(0, 150)) {
    const li = document.createElement("li");
    li.innerHTML = `<b></b><span></span>`;
    li.querySelector("b")!.textContent = r.label;
    li.querySelector("span")!.textContent = r.detail;
    li.onclick = () => focusItem(r);
    ul.append(li);
  }
  minimap.setMarkers(results.slice(0, 5000).map((r) => r.position));
  const wantIsolate = isolateInput.checked && active;
  if (wantIsolate || isolated) {
    search.isolate(wantIsolate ? new Set(results.flatMap((r) => (r.placement ? [r.placement] : []))) : null);
    isolated = wantIsolate;
  }
}
function focusItem(r: SearchItem) {
  if (r.placement && current) {
    const batch = current.batches.find((b) => b.placements.includes(r.placement!));
    if (batch) {
      inspector.show(current, { batch, placement: r.placement, point: r.position });
      inspector.onFlyTo?.(r.position, Math.max(5, batch.part.lods[0].geometry.boundingSphere?.radius ?? 5));
      return;
    }
  }
  if (r.object && current) {
    inspector.showObject(current, r.object, r.hasPosition === false ? null : r.position);
    if (r.hasPosition === false) return;
  }
  inspector.onFlyTo?.(r.position, 6);
}
let searchTimer = 0;
qInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(runSearch, 200);
});
catSelect.addEventListener("change", runSearch);
isolateInput.addEventListener("change", runSearch);

// ---------- inspector (click / I) ----------
const inspector = new Inspector(scene, camera, $("inspector"));
inspector.onFindSame = (model) => {
  qInput.value = model.replace(/^models\//, "");
  catSelect.value = "all";
  runSearch();
};
// names in a script ("sipka03", findactor …) open that object
inspector.onOpenObject = (name) => {
  const n = name.toLowerCase();
  const items = search?.items.filter((it) => it.label.trim().toLowerCase() === n) ?? [];
  const best = items.find((it) => it.placement) ?? items[0];
  if (best) focusItem(best);
  else status.textContent = `Objekt „${name}“ v misi není (nebo nemá pozici).`;
};
let flight: { from: THREE.Vector3; to: THREE.Vector3; look: THREE.Vector3; t: number } | null = null;
inspector.onFlyTo = (target, radius) => {
  if (walker) stopWalking();
  if (driver) {
    parked = driver;
    driver = null;
    updateDriveUi();
  }
  const dir = camera.position.clone().sub(target).setY(0).normalize();
  if (dir.lengthSq() === 0) dir.set(1, 0, 0);
  const dist = Math.max(radius * 2.2, 8);
  const to = target.clone().add(dir.multiplyScalar(dist)).add(new THREE.Vector3(0, dist * 0.5, 0));
  flight = { from: camera.position.clone(), to, look: target.clone(), t: 0 };
};
const pickAt = (ndc: THREE.Vector2) => {
  if (!current) return;
  inspector.show(current, inspector.pick(current, ndc));
};
let downAt: { x: number; y: number } | null = null;
renderer.domElement.addEventListener("pointerdown", (e) => (downAt = { x: e.clientX, y: e.clientY }));
renderer.domElement.addEventListener("pointerup", (e) => {
  if (!downAt || controls.locked || e.button !== 0) return;
  const moved = Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y);
  downAt = null;
  if (moved > 4) return;
  const r = renderer.domElement.getBoundingClientRect();
  pickAt(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1));
});
window.addEventListener("keydown", (e) => {
  if ((e.target as HTMLElement)?.tagName === "INPUT") return;
  if (e.code === "KeyI" && (e.target as HTMLElement)?.tagName !== "INPUT") pickAt(new THREE.Vector2(0, 0));
  if (e.code === "Escape" && !controls.locked) inspector.clear();
});
document.addEventListener("pointerlockchange", () => ($("crosshair").hidden = !controls.locked));
const layerIds = ["scene4ds", "objects", "cache", "glows"] as const;
for (const id of layerIds) {
  $<HTMLInputElement>(`lay-${id}`).addEventListener("change", (e) => {
    if (current) current.layers[id].visible = (e.target as HTMLInputElement).checked;
  });
}
const lightmapsInput = $<HTMLInputElement>("useLightmaps");
lightmapsInput.checked = lightmapsEnabled();
lightmapsInput.addEventListener("change", () => {
  setLightmapsEnabled(lightmapsInput.checked);
  if (current) void open(current.name); // geometry and materials are built at load time
});
$<HTMLInputElement>("wire").addEventListener("change", (e) => {
  const on = (e.target as HTMLInputElement).checked;
  current?.root.traverse((o) => {
    const mats = (o as THREE.Mesh).material;
    if (!mats) return;
    for (const m of Array.isArray(mats) ? mats : [mats]) (m as THREE.MeshLambertMaterial).wireframe = on;
  });
});

// --- ambient sounds ---
const audioListener = new THREE.AudioListener();
camera.add(audioListener);
let sounds: MissionSounds | null = null;
let transit: Transit | null = null;
let doors: Doors | null = null;
let lamps: SignalLamps | null = null;
const viewerLocal = new THREE.Vector3();
const soundsInput = $<HTMLInputElement>("sounds");
const soundVol = $<HTMLInputElement>("soundVol");
const soundInfo = $<HTMLElement>("soundInfo");
soundsInput.checked = localStorage.getItem("useSounds") === "1";
soundVol.value = localStorage.getItem("soundVolume") ?? soundVol.value;
soundsInput.addEventListener("change", () => {
  localStorage.setItem("useSounds", soundsInput.checked ? "1" : "0");
  sounds?.setEnabled(soundsInput.checked);
});
soundVol.addEventListener("input", () => {
  localStorage.setItem("soundVolume", soundVol.value);
  sounds?.setVolume(Number(soundVol.value));
});
// browsers start audio only after a user gesture → resume on the first click / key
for (const ev of ["pointerdown", "keydown"]) {
  window.addEventListener(ev, () => {
    if ((soundsInput.checked || musicInput.checked) && audioListener.context.state !== "running") void audioListener.context.resume();
  });
}
// --- rain (scene2 chunk 0xaef0, the mise09-* maps; can be switched on anywhere) ---
let rain: Rain | null = null;
const rainInput = $<HTMLInputElement>("rain");
const rainInfo = $<HTMLElement>("rainInfo");
function setRain(on: boolean) {
  rain?.dispose();
  rain = null;
  if (on && current) {
    rain = new Rain(current);
    scene.add(rain.mesh);
  }
  rainInfo.textContent = !current
    ? ""
    : current.scene2.rain?.enabled
      ? `(v misi prší${rain?.shelterCount ? `, ${rain.shelterCount} přístřešky` : ""})`
      : "(mise je suchá – zapnutím se přidá)";
}
rainInput.addEventListener("change", () => setRain(rainInput.checked));

// --- music (AB.dta) ---
let music: MissionMusic | null = null;
const musicInput = $<HTMLInputElement>("music");
const musicVol = $<HTMLInputElement>("musicVol");
const musicTrack = $<HTMLSelectElement>("musicTrack");
const musicInfo = $<HTMLElement>("musicInfo");
musicInput.checked = localStorage.getItem("useMusic") === "1";
musicVol.value = localStorage.getItem("musicVolume") ?? musicVol.value;
musicInput.addEventListener("change", () => {
  localStorage.setItem("useMusic", musicInput.checked ? "1" : "0");
  music?.setEnabled(musicInput.checked);
});
musicVol.addEventListener("input", () => {
  localStorage.setItem("musicVolume", musicVol.value);
  music?.setVolume(Number(musicVol.value));
});
musicTrack.addEventListener("change", () => {
  music?.setChoice(musicTrack.value);
  if (musicTrack.value && !musicInput.checked) {
    musicInput.checked = true;
    musicInput.dispatchEvent(new Event("change"));
  }
});
let allMusic: string[] = [];
void fetch("/game-api/music")
  .then((r) => (r.ok ? r.json() : []))
  .then((list: string[]) => {
    allMusic = list;
    fillMusicTracks();
  })
  .catch(() => {});
/** select: auto, then this mission's tracks (zones, script), then everything else in sounds/music */
function fillMusicTracks() {
  const keep = musicTrack.value;
  const own = new Set<string>([...(music?.zones.map((z) => z.file) ?? []), ...(music?.scriptTracks ?? [])]);
  const opts = [new Option(music && !music.hasAuto ? "auto – mise nemá hudbu" : "auto – podle čtvrti / mise", "")];
  const label = (f: string) => f.replace(/\.ogg$/i, "");
  if (own.size) {
    const g = document.createElement("optgroup");
    g.label = "v této misi";
    for (const f of [...own].sort()) g.append(new Option(label(f), f));
    opts.push(g as unknown as HTMLOptionElement);
  }
  const rest = allMusic.filter((f) => !own.has(f));
  if (rest.length) {
    const g = document.createElement("optgroup");
    g.label = "ostatní";
    for (const f of rest) g.append(new Option(label(f), f));
    opts.push(g as unknown as HTMLOptionElement);
  }
  musicTrack.replaceChildren(...opts);
  musicTrack.value = [...own, ...rest].includes(keep) ? keep : "";
}

function soundStatus() {
  if (!sounds) return "";
  if (!sounds.count) return "(mise nemá zvuky)";
  return soundsInput.checked ? `(${sounds.playing} hraje z ${sounds.count})` : `(${sounds.count})`;
}

/** day ↔ night counterparts (same map, own lights, fog and lightmaps) */
function counterpart(name: string): string | null {
  const other = name.endsWith("noc") ? name.slice(0, -3) : name + "noc";
  return [...missionSelect.options].some((o) => o.value === other) ? other : null;
}
const todLabel = $<HTMLElement>("todLabel");
const dayNightBtn = $<HTMLButtonElement>("dayNight");
function showTimeOfDay(m: LoadedMission) {
  const d = m.daylight;
  todLabel.textContent = d < 0.5 ? "noc" : d < 0.75 ? "šero / zataženo" : "den";
  todLabel.title = `světlo z mise: ${(d * 100).toFixed(0)} %` + (m.fog ? `, mlha ${(m.fog.nearPct * 100).toFixed(0)}–${(m.fog.farPct * 100).toFixed(0)} % dohledu` : "");
  const other = counterpart(m.name);
  dayNightBtn.hidden = !other;
  if (other) dayNightBtn.textContent = other.endsWith("noc") ? "🌙 přepnout na noc" : "☀ přepnout na den";
}
dayNightBtn.addEventListener("click", () => {
  const other = current && counterpart(current.name);
  if (!other) return;
  missionSelect.value = other;
  void open(other, true);
});

async function open(name: string, keepCamera = false) {
  stopWalking();
  disposeCars();
  const camPos = camera.position.clone();
  const camDir = camera.getWorldDirection(new THREE.Vector3());
  if (current) {
    scene.remove(current.root);
    skyScene.remove(current.layers.backdrop);
    current = null;
  }
  inspector.clear();
  missionSelect.disabled = true;
  const t0 = performance.now();
  try {
    const m = await loadMission(name, (msg) => (status.textContent = msg));
    perf.phase("loadMission hotovo");
    current = m;
    scene.add(m.root);
    skyScene.add(m.layers.backdrop);
    m.root.add(lightPool.group);
    lightPool.setLights(m.localLights);
    if (m.fog) {
      SKY.copy(m.fog.color);
      fogNearPct = Math.min(m.fog.nearPct, 0.9);
      fogFarPct = Math.max(m.fog.farPct, fogNearPct + 0.05);
    } else {
      SKY.set(0x9fb4c8);
      fogNearPct = 0.35;
      fogFarPct = 1;
    }
    skyScene.background = SKY;
    applyFar();
    for (const id of layerIds) m.layers[id].visible = $<HTMLInputElement>(`lay-${id}`).checked;
    defaultLights.visible = m.lights.length === 0;

    showTimeOfDay(m);

    // place camera
    const center = m.bounds.getCenter(new THREE.Vector3());
    if (keepCamera) {
      camera.position.copy(camPos);
      controls.lookAt(camPos.clone().add(camDir));
    } else if (m.startPosition) {
      camera.position.copy(m.startPosition).add(new THREE.Vector3(0, 120, 160));
      controls.lookAt(m.startPosition);
    } else {
      const size = m.bounds.getSize(new THREE.Vector3());
      camera.position.copy(center).add(new THREE.Vector3(0, Math.max(30, size.y), Math.max(30, size.z * 0.3)));
      controls.lookAt(center);
    }
    perf.time("minimapa", () => minimap.render(renderer, scene, m));
    measureFirstFrame = true;
    search = new MissionSearch(m);
    debug?.dispose();
    debug = new DebugLayers(m);
    clearDiff();
    cmpSelect.replaceChildren(...[...missionSelect.options].filter((o) => o.value !== name).map((o) => new Option(o.text, o.value)));
    sounds?.dispose();
    sounds = new MissionSounds(m, audioListener);
    scene.add(sounds.group);
    sounds.setVolume(Number(soundVol.value));
    sounds.setEnabled(soundsInput.checked);
    rainInput.checked = !!m.scene2.rain?.enabled;
    setRain(rainInput.checked);
    music?.dispose();
    music = new MissionMusic(m, audioListener);
    fillMusicTracks();
    music.setChoice(musicTrack.value);
    music.setVolume(Number(musicVol.value));
    music.setEnabled(musicInput.checked);
    lamps?.dispose();
    lamps = new SignalLamps(m);
    await lamps.init();
    ambient?.dispose();
    ambient = new AmbientLife(m);
    ambient.signals = lamps.traffic;
    fillCarModels();
    doors?.dispose();
    doors = new Doors(m.doors);
    m.layers.scene4ds.add(doors.group);
    bridgesBtn.hidden = !doors.bridgeCount;
    bridgesBtn.textContent = "Zvednout mosty";
    doors.onSound = (file, at) => void sounds?.playOneShot(file, m.root.localToWorld(at.clone()));
    transit?.dispose();
    transit = new Transit(m);
    await transit.init(m.vehicles);
    for (const c of scenePeople) c.dispose();
    scenePeople = await spawnScenePeople(m.people, m.layers.objects);
    ambientStatus.textContent = describeAmbient();
    for (const el of document.querySelectorAll<HTMLInputElement>("[data-debug]")) if (el.checked) void debug.setVisible(el.dataset.debug as never, true);
    isolated = false;
    runSearch();
    status.textContent = `${name} načteno za ${((performance.now() - t0) / 1000).toFixed(1)} s`;
    location.hash = name;
    console.info("mission", m);
    if (assetStats.missingModels.size) console.warn("missing models", [...assetStats.missingModels]);
    if (assetStats.missingTextures.size) console.warn("missing textures", [...assetStats.missingTextures]);
    if (assetStats.failedModels.size) console.warn("failed models", assetStats.failedModels);
  } catch (e) {
    status.textContent = `Chyba: ${(e as Error).message}`;
    console.error(e);
  } finally {
    missionSelect.disabled = false;
  }
}

missionSelect.addEventListener("change", () => open(missionSelect.value));

async function init() {
  const res = await fetch("/game-api/missions");
  const missions: string[] = res.ok ? await res.json() : [];
  if (!missions.length) {
    status.textContent = "Žádné mise – spusť nejdřív `npm run extract` (viz README).";
    return;
  }
  for (const m of missions) missionSelect.add(new Option(m, m));
  const wanted = decodeURIComponent(location.hash.slice(1)).toLowerCase();
  const first = missions.includes(wanted) ? wanted : missions.includes("freeride") ? "freeride" : missions[0];
  missionSelect.value = first;
  await open(first);
}
init();

// ---------- loop ----------
function drawFrame() {
  renderer.autoClear = true;
  renderer.render(skyScene, camera);
  renderer.autoClear = false;
  renderer.clearDepth();
  renderer.render(scene, camera);
  renderer.autoClear = true;
}
const timer = new THREE.Timer();
timer.connect(document);
let frames = 0;
let fpsTime = 0;
let fps = 0;
renderer.setAnimationLoop((t) => {
  timer.update(t);
  const dt = Math.min(timer.getDelta(), 0.1);
  if (flight) {
    flight.t = Math.min(1, flight.t + dt / 1.2);
    const k = flight.t * flight.t * (3 - 2 * flight.t);
    camera.position.lerpVectors(flight.from, flight.to, k);
    controls.lookAt(flight.look);
    if (flight.t >= 1) flight = null;
  } else if (driver) driver.update(dt);
  else if (walker) walker.update(dt);
  else controls.update(dt);
  camera.updateMatrixWorld();
  current?.update(camera, lodScale);
  minimap.update(camera);
  if (current && lampsInput.checked) {
    const camLocal = camera.position.clone();
    camLocal.z = -camLocal.z;
    lightPool.update(camLocal, dt);
  }
  current?.layers.backdrop.position.copy(camera.position); // sky box follows the camera
  updateAnimatedTextures(t);
  parked?.update(dt, false);
  if (ambient && (driver || parked)) {
    // traffic keeps its distance from the player's car, and the car bumps into traffic
    const cars = [driver, parked].filter((c): c is Driver => !!c);
    ambient.obstacles = cars.map((c) => new THREE.Vector3(c.pos.x, c.pos.y, -c.pos.z));
    if (driver) ambient.carCircles(driver.obstacles);
  }
  ambient?.update(dt);
  sounds?.update(dt);
  music?.update();
  rain?.update(dt, camera);
  transit?.update(dt);
  lamps?.update(Math.min(dt, 0.1));
  if (doors?.count && current) {
    doors.update(dt, current.root.worldToLocal(viewerLocal.copy(camera.position)));
    if (ambient) ambient.blockers = doors.bridgeCount ? doors.raisedBridges() : [];
  }
  for (const c of scenePeople) c.update(dt);
  if (measureFirstFrame) {
    // first frame after loading uploads textures/geometry to the GPU and compiles shaders
    measureFirstFrame = false;
    perf.phase("(do 1. snímku)");
    drawFrame();
    renderer.getContext().finish();
    perf.phase("1. snímek (GPU upload)");
    $("perfReport").textContent = perf.report();
    console.info(`načítání ${current?.name}\n${perf.report()}`);
  } else drawFrame();
  frames++;
  fpsTime += dt;
  if (fpsTime > 0.5) {
    fps = frames / fpsTime;
    frames = 0;
    fpsTime = 0;
    const p = camera.position;
    const info = renderer.info.render;
    const mi = current?.info;
    soundInfo.textContent = soundStatus();
    if (driver) driveSpeed.textContent = `${driver.kmh.toFixed(0)} km/h`;
    musicInfo.textContent = music?.status() ?? "";
    statsEl.textContent =
      `${fps.toFixed(0)} FPS · ${info.calls} draw calls · ${(info.triangles / 1000).toFixed(0)}k tri\n` +
      `pozice ${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${(-p.z).toFixed(1)} (Mafia souř.)\n` +
      `rychlost ${controls.speed.toFixed(0)} m/s\n` +
      (mi ? `${mi.placements} umístění · ${mi.uniqueModels} modelů\n` : "") +
      (assetStats.missingModels.size || assetStats.missingTextures.size
        ? `chybí: ${assetStats.missingModels.size} modelů, ${assetStats.missingTextures.size} textur`
        : "");
  }
});

// handy for debugging from the devtools console
Object.assign(window as unknown as Record<string, unknown>, { viewer: { THREE, scene, camera, controls, renderer, inspector, pickAt, minimap, perf, get walker() { return walker; }, get driver() { return driver; }, get parked() { return parked; }, get mission() { return current; }, get sounds() { return sounds; }, get music() { return music; }, get rain() { return rain; }, get transit() { return transit; }, get doors() { return doors; }, get lamps() { return lamps; }, get ambient() { return ambient; } } });
