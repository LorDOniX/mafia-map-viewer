import * as THREE from "three";
import { FlyControls } from "./controls/fly.ts";
import { Walker } from "./controls/walk.ts";
import { Driver, specFromVehicle } from "./controls/drive.ts";
import { CarAudio } from "./world/carAudio.ts";
import { Cutscene } from "./world/cutscene.ts";
import { scriptCutscenes, parseTextDb } from "./formats/cutscene.ts";
import { scriptOf } from "./formats/script.ts";
import { parseVehicles, parseCarIndex, parseCarCyclopedia, type VehicleDef, type CarCyclopediaEntry } from "./formats/vehicles.ts";
import { CollisionWorld } from "./world/collision.ts";
import { loadMission, type LoadedMission } from "./world/mission.ts";
import { MissionSounds } from "./world/sounds.ts";
import { MissionMusic } from "./world/music.ts";
import { Rain } from "./world/rain.ts";
import { TimeOfDay, formatHour } from "./world/timeofday.ts";
import { Transit } from "./world/transit.ts";
import { Movers } from "./world/movers.ts";
import { AnimatedObjects } from "./world/animated.ts";
import { Props } from "./world/props.ts";
import { setReactionWorld } from "./world/reactions.ts";
import { ScriptActors } from "./world/scriptActors.ts";
import { speak } from "./world/speech.ts";
import { CarLights } from "./world/carLights.ts";
import { SectorCulling } from "./world/sectors.ts";
import { Pumps } from "./world/pumps.ts";
import { parseCheckBin } from "./formats/navigation.ts";
import { Ride, seatName, type RideSounds } from "./controls/ride.ts";
import { Doors } from "./world/doors.ts";
import { SignalLamps } from "./world/signals.ts";
import { stats as assetStats, updateAnimatedTextures, setTextureSupport, loadModel, fetchGameFile, vanillaData, loadRawTexture, type ModelTemplate } from "./world/assets.ts";
import { Inspector } from "./ui/inspector.ts";
import { setupShotCompare } from "./ui/shotCompare.ts";
import { LoadScreen, loadScreens } from "./ui/loadScreen.ts";
import { LightPool } from "./world/lightpool.ts";
import { Minimap } from "./ui/minimap.ts";
import { DebugLayers, DEBUG_LAYERS } from "./world/debugLayers.ts";
import { AmbientLife } from "./world/ambient.ts";
import { MissionParticles } from "./world/particles.ts";
import { Shadows } from "./world/shadows.ts";
import { Shooting, WEAPONS } from "./world/shooting.ts";
import { parseSoundsDat, parseMaterialsDef, pickSoundFile, type GameSound, type SurfaceMaterial } from "./formats/soundTables.ts";
import { lightmapsEnabled, setLightmapsEnabled } from "./world/lightmaps.ts";
import { spawnScenePeople, type Character } from "./world/characters.ts";
import { perf } from "./world/perf.ts";
import { compareMissions, diffPins, DIFF_COLORS, type DiffEntry, type DiffKind } from "./world/compare.ts";
import { MissionSearch, CATEGORIES, type SearchItem } from "./ui/search.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- renderer / scene ----------
const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true, stencil: true });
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
const vanillaInput = $<HTMLInputElement>("vanilla");
vanillaInput.checked = vanillaData;
vanillaInput.addEventListener("change", () => {
  localStorage.setItem("vanillaData", vanillaInput.checked ? "1" : "0");
  location.reload();
});
setupShotCompare();
const loadScreen = new LoadScreen($("loadScreen"));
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
  shooting.trigger(false);
  shooting.select(-1);
  updateWeaponHud();
  walkBtn.classList.remove("on");
  walkBtn.textContent = "Chodit po mapě (F)";
  $("walkHint").hidden = true;
}
function collisionFor(m: LoadedMission): Promise<CollisionWorld | null> {
  let p = collisionCache.get(m);
  if (!p) collisionCache.set(m, (p = CollisionWorld.build(m)));
  return p;
}
// ---------- shooting while walking (shooting.ts) ----------
let walkWorld: CollisionWorld | null = null;
const shooting = new Shooting(camera, {
  world: () => (walker ? walkWorld : null),
  particles: () => particles,
  sounds: () => (soundsInput.checked ? sounds : null),
  root: () => current?.root ?? null,
  cars: () => [...(ambient?.movingCars ?? []), ...(shadows?.parkedCars ?? []), ...[driver, parked].filter((d): d is Driver => !!d).map((d) => ({ tpl: d.car.tpl, matrix: d.car.group.matrix }))],
  night: () => nightLevel > 0.5,
});
scene.add(shooting.holes);
const weaponHud = $("weaponHud");
const weaponIcons = new Map<string, Promise<HTMLCanvasElement | null>>();
/** a texture of the game as a canvas (HUD icons) */
function iconCanvas(name: string): Promise<HTMLCanvasElement | null> {
  let p = weaponIcons.get(name);
  if (!p) {
    p = loadRawTexture(name, true).then((t) => {
      const img = t?.image as { data: Uint8Array; width: number; height: number } | undefined;
      if (!img) return null;
      const c = document.createElement("canvas");
      c.width = img.width;
      c.height = img.height;
      c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0);
      return c;
    });
    weaponIcons.set(name, p);
  }
  return p;
}
function updateWeaponHud() {
  const w = WEAPONS[shooting.weapon];
  weaponHud.hidden = !w;
  $("crosshair").hidden = !w && !controls.locked;
  if (!w) return;
  const i = shooting.weapon;
  void Promise.all([iconCanvas(w.icon), shooting.weaponName(i)]).then(([icon, name]) => {
    if (shooting.weapon !== i) return;
    const c = weaponHud.querySelector("canvas")!;
    c.width = icon?.width ?? 0;
    c.height = icon?.height ?? 0;
    if (icon) c.getContext("2d")!.drawImage(icon, 0, 0);
    weaponHud.querySelector("span")!.textContent = `${i + 1} · ${name}`;
  });
}
window.addEventListener("keydown", (e) => {
  const tag = (e.target as HTMLElement)?.tagName;
  if (!walker || tag === "INPUT" || tag === "SELECT") return;
  const n = /^Digit([0-9])$/.exec(e.code);
  if (!n) return;
  shooting.select(Number(n[1]) - 1);
  updateWeaponHud();
});
// footsteps by surface: klz material → materials.def → sound id (shoes f01) → sounds.dat files
let stepTables: Promise<{ table: Map<number, GameSound>; materials: SurfaceMaterial[] }> | null = null;
const SHOES = 1;
function playFootstep(pos: THREE.Vector3, material: number) {
  if (!soundsInput.checked) return;
  stepTables ??= Promise.all([fetchGameFile("tables/sounds.dat"), fetchGameFile("tables/materials.def")]).then(([s, m]) => ({
    table: s ? parseSoundsDat(s) : new Map<number, GameSound>(),
    materials: m ? parseMaterialsDef(m) : [],
  }));
  const at = pos.clone();
  void stepTables.then(({ table, materials }) => {
    const own = materials[material]?.steps[SHOES] ?? -1;
    const s = table.get(own >= 0 ? own : (materials[1]?.steps[SHOES] ?? -1)); // no material → asphalt
    const file = s && pickSoundFile(s);
    if (s && file) void sounds?.playOneShot(file, at, s.far, s.volume);
  });
}
async function startWalking(from?: THREE.Vector3) {
  const m = current;
  if (!m) return;
  walkBtn.textContent = "načítám kolize…";
  const world = await collisionFor(m);
  if (current !== m) return;
  props?.setWorld(world);
  setReactionWorld(world);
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
  w.onStep = playFootstep;
  walkWorld = world;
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
    stopRide();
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

// ---------- cut-scenes (records/*.rep started by mission scripts) ----------
let cutscene: Cutscene | null = null;
let subtitles: Promise<Map<number, string>> | null = null;
// subtitle language (textdb_cz / _en / _de.def, same ids); the voices stay Czech
const subLang = $<HTMLSelectElement>("subLang");
subLang.value = ["cz", "en", "de"].includes(localStorage.getItem("subtitleLang") ?? "") ? localStorage.getItem("subtitleLang")! : "cz";
subLang.addEventListener("change", () => {
  localStorage.setItem("subtitleLang", subLang.value);
  location.reload();
});
const loadSubtitles = () =>
  (subtitles ??= fetchGameFile(`tables/textdb_${subLang.value}.def`).then((b) => (b ? parseTextDb(b) : new Map<number, string>())));
const cutsceneRow = $("cutsceneRow");
const cutsceneSelect = $<HTMLSelectElement>("cutsceneSelect");
const cutscenePlay = $<HTMLButtonElement>("cutscenePlay");
const cutsceneBar = $("cutsceneBar");
const fmtMs = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
function fillCutscenes(m: LoadedMission) {
  const seen = new Map<string, { rep: string; chg: string | null; owner: string }>();
  for (const o of m.scene2.objects) {
    const text = scriptOf(o);
    if (!text) continue;
    for (const c of scriptCutscenes(text)) if (!seen.has(c.rep.toLowerCase())) seen.set(c.rep.toLowerCase(), { ...c, owner: o.name });
  }
  cutsceneSelect.replaceChildren(
    ...[...seen.values()].map((c) => {
      const opt = new Option(`${c.rep.replace(/\.rep$/i, "")} (skript ${c.owner})`, JSON.stringify(c));
      return opt;
    }),
  );
  cutsceneRow.hidden = !seen.size;
}
/** hide the map's own objects (and scene2 people) that a cut-scene replaces with its own copies */
function hideMapObjects(names: Set<string>, hidden: boolean) {
  const m = current;
  if (!m || !names.size) return;
  for (const b of m.batches) b.placements.forEach((p, i) => names.has(p.name.toLowerCase()) && b.setHidden(i, hidden));
  m.refreshHidden();
  m.people.forEach((p, i) => {
    if (names.has(p.placement.name.toLowerCase()) && scenePeople[i]) scenePeople[i].root.visible = !hidden;
  });
}
async function playCutscene() {
  const m = current;
  if (!m || !cutsceneSelect.value) return;
  stopCutscene();
  stopRide(false);
  const def = JSON.parse(cutsceneSelect.value) as { rep: string; chg: string | null };
  if (driver) {
    parked = driver;
    driver = null;
    updateDriveUi();
  }
  if (walker) stopWalking();
  flight = null;
  const ctx = audioListener.context;
  void ctx.resume();
  const cs = new Cutscene(m, def.rep, def.chg, { audio: ctx, destination: carBusNode(), subtitles: await loadSubtitles(), hide: hideMapObjects });
  cutscenePlay.disabled = true;
  try {
    await cs.init((s) => (status.textContent = `cutscéna ${cs.name}: načítám ${s}…`));
  } catch (e) {
    status.textContent = `Cutscénu ${def.rep} nejde přehrát: ${(e as Error).message}`;
    cs.dispose();
    cutscenePlay.disabled = false;
    return;
  }
  cutscenePlay.disabled = false;
  if (current !== m) {
    cs.dispose();
    return;
  }
  cutscene = cs;
  if (ambient) ambient.group.visible = false;
  status.textContent = `cutscéna ${cs.name} (${fmtMs(cs.duration)})` + (cs.missing.length ? ` – chybí: ${cs.missing.slice(0, 6).join(", ")}${cs.missing.length > 6 ? "…" : ""}` : "");
  $("cutsceneName").textContent = cs.name;
  $("cutscenePause").textContent = "⏸";
  cutsceneBar.hidden = false;
  document.body.classList.add("cinema");
  if (document.pointerLockElement) document.exitPointerLock();
}
function updateCutsceneBar() {
  if (!cutscene) return;
  $("cutsceneTime").textContent = `${fmtMs(cutscene.time)} / ${fmtMs(cutscene.duration)}`;
  const sub = cutscene.currentSubtitle;
  const el = $("cutsceneSub");
  if (el.textContent !== sub) el.textContent = sub;
}
function stopCutscene() {
  if (!cutscene) return;
  const cs = cutscene;
  cutscene = null;
  cs.dispose();
  cutsceneBar.hidden = true;
  document.body.classList.remove("cinema", "cinema-ui");
  if (ambient) ambient.group.visible = true;
  camera.fov = 65;
  camera.updateProjectionMatrix();
  camera.up.set(0, 1, 0);
  controls.lookAt(camera.position.clone().add(camera.getWorldDirection(new THREE.Vector3()).setY(0).normalize()));
}
cutscenePlay.addEventListener("click", () => {
  cutscenePlay.blur();
  void playCutscene();
});
cutsceneSelect.addEventListener("change", () => cutsceneSelect.blur());
$("cutsceneStop").addEventListener("click", stopCutscene);
$("cutsceneRestart").addEventListener("click", () => cutscene?.restart());
$("cutscenePanel").addEventListener("click", () => document.body.classList.toggle("cinema-ui"));
function toggleCutscenePause() {
  if (!cutscene) return;
  cutscene.setPaused(!cutscene.paused);
  $("cutscenePause").textContent = cutscene.paused ? "▶" : "⏸";
}
$("cutscenePause").addEventListener("click", toggleCutscenePause);
window.addEventListener("keydown", (e) => {
  if (!cutscene) return;
  if (e.code === "Escape") stopCutscene();
  else if (e.code === "Tab") {
    e.preventDefault();
    document.body.classList.toggle("cinema-ui");
  } else if (e.code === "Space") {
    e.preventDefault();
    toggleCutscenePause();
  }
});

// ---------- driving (V) ----------
let driver: Driver | null = null; // the car being driven
let parked: Driver | null = null; // the car left standing after getting out
const driveBtn = $<HTMLButtonElement>("driveBtn");
const carSelect = $<HTMLSelectElement>("carModel");
const driveHint = $("driveHint");
const driveSpeed = $("driveSpeed");
let allCarModels: string[] = [];
/** tables/vehicles.bin by lower-case name (= model "<name>00.4ds"), display names from carindex.def */
const vehicles = new Map<string, VehicleDef>();
let carNames = new Map<string, string>();
const carAudio = new WeakMap<Driver, CarAudio>();
let carBus: GainNode | null = null;
void fetch("/game-api/models")
  .then((r) => (r.ok ? r.json() : []))
  .then((list: [string, number][]) => {
    allCarModels = list.map(([n]) => n).filter((n) => /00\.4ds$/.test(n));
    fillCarModels();
  })
  .catch(() => {});
void Promise.all([fetchGameFile("tables/vehicles.bin"), fetchGameFile("tables/carindex.def")]).then(([v, c]) => {
  try {
    if (v) for (const d of parseVehicles(v)) vehicles.set(d.name.toLowerCase(), d);
    if (c) carNames = parseCarIndex(c);
  } catch (e) {
    console.warn("vehicles.bin", e);
  }
  fillCarModels();
});
const carBase = (model: string) => model.replace(/^models\//, "").replace(/00\.4ds$/i, "").toLowerCase();
/** the mission's traffic cars first, then every car of the game (vehicles.bin; without it every "<name>00.4ds") */
function fillCarModels() {
  const own = [...new Set(ambient?.defs.cars.map((c) => c.model.replace(/^models\//, "").toLowerCase()) ?? [])];
  const all = allCarModels.filter((f) => !vehicles.size || vehicles.has(carBase(f)));
  const label = (f: string) => {
    const b = carBase(f);
    const n = carNames.get(b);
    return n ? `${n} (${b})` : b;
  };
  const group = (title: string, files: string[]) => {
    const g = document.createElement("optgroup");
    g.label = title;
    g.append(...files.map((f) => new Option(label(f), `models/${f}`)).sort((a, b) => a.text.localeCompare(b.text)));
    return g;
  };
  const keep = localStorage.getItem("carModel") ?? carSelect.value;
  const groups: HTMLOptGroupElement[] = [];
  if (own.length) groups.push(group("provoz této mise", own));
  if (all.length) groups.push(group(`všechna auta (${all.length})`, all));
  carSelect.replaceChildren(...groups);
  if ([...carSelect.options].some((o) => o.value === keep)) carSelect.value = keep;
  void showCarInfo();
}
function carBusNode(): GainNode {
  if (!carBus) {
    carBus = audioListener.context.createGain();
    carBus.connect(audioListener.getInput());
  }
  carBus.gain.value = Number(soundVol.value);
  return carBus;
}
/** engine sound follows who sits in which car: the driven one runs, a parked one is switched off */
function updateCarAudio() {
  for (const d of [driver, parked]) {
    if (!d) continue;
    const a = carAudio.get(d);
    if (!a) continue;
    const want = d === driver && !d.engineDead && soundsInput.checked;
    if (want && !a.isRunning) void a.start();
    else if (!want && a.isRunning) a.stop();
    if (d === driver) {
      a.update({ rpm: d.rpm, load: d.load, reverse: d.gear === -1, slip: d.slip });
      a.setHorn(d.hornHeld && soundsInput.checked);
    }
  }
}
carSelect.addEventListener("change", () => {
  localStorage.setItem("carModel", carSelect.value);
  carSelect.blur();
  void showCarInfo();
});
// the game's car encyclopedia (carcyclopedia.def + texts in the subtitle language)
let cyclopedia: Promise<Map<string, CarCyclopediaEntry>> | null = null;
async function showCarInfo() {
  cyclopedia ??= fetchGameFile("tables/carcyclopedia.def").then((b) => (b ? parseCarCyclopedia(b) : new Map()));
  const [entries, texts] = await Promise.all([cyclopedia, loadSubtitles()]);
  const e = entries.get(carBase(carSelect.value));
  const el = $("carInfo");
  if (!e) {
    el.textContent = "";
    el.title = "";
    return;
  }
  const spec = (texts.get(e.specText) ?? "").split("~").filter(Boolean);
  const colors = e.colorTexts.map((id) => texts.get(id)).filter(Boolean);
  // short line (power, top speed), everything in the tooltip
  el.textContent = [e.name, ...spec.filter((s) => /HP|mph/i.test(s))].join(" · ");
  el.title = [e.name, ...spec, colors.length ? colors.join(", ") : ""].filter(Boolean).join("\n");
}
function updateDriveUi() {
  driveBtn.classList.toggle("on", !!driver);
  driveBtn.textContent = driver ? "Vystoupit (V)" : "Řídit auto (V)";
  driveBtn.title = parked
    ? "Do 10 m od zaparkovaného auta do něj nastoupíš, jinak se objeví nové (V)"
    : "Auto se objeví před tebou (při chůzi) nebo na zemi pod kamerou (V)";
  driveHint.hidden = driveSpeed.hidden = !driver;
}
function disposeCars() {
  for (const d of [driver, parked]) if (d) carAudio.get(d)?.dispose();
  driver?.dispose();
  parked?.dispose();
  driver = parked = null;
  if (ambient) ambient.obstacles = [];
  updateDriveUi();
}
async function startDriving() {
  const m = current;
  if (!m || driver) return;
  stopRide();
  driveBtn.textContent = "načítám…";
  const world = await collisionFor(m);
  if (current !== m) return;
  props?.setWorld(world);
  setReactionWorld(world);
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
    const def = vehicles.get(carBase(carSelect.value)) ?? vehicles.get("taxi");
    if (def) {
      d.spec = specFromVehicle(def.power, def.mass, def.gears);
      carAudio.set(d, new CarAudio(audioListener.context, def, carBusNode()));
    }
    // walking: the car appears a few metres ahead; flying: on the ground below the camera
    const at = walker ? me.clone().addScaledVector(fwd, 4 + d.length / 2) : me;
    if (!d.place(at.x, walker ? me.y + 1 : at.y, at.z, heading)) {
      d.dispose();
      updateDriveUi();
      status.textContent = "Pod kamerou není žádná zem – přeleť nad silnici a zkus to znovu.";
      return;
    }
    if (parked) carAudio.get(parked)?.dispose();
    parked?.dispose();
    parked = null;
  }
  const car = d;
  car.onGear = () => carAudio.get(car)?.gearChange();
  car.onCrash = (impact, _at, glass) => {
    carAudio.get(car)?.crash(impact, glass);
    if (car.engineDead) status.textContent = "Motor odešel – O auto opraví.";
    else if (impact > 6) status.textContent = `Bum! (${(impact * 3.6).toFixed(0)} km/h, poškození ${car.damage.toFixed(0)} %)`;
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

// ---------- riding a tram / the elevated train (T) ----------
let ride: Ride | null = null;
let rideSounds: Promise<RideSounds> | null = null;
const rideBtn = $<HTMLButtonElement>("rideBtn");
const rideHud = $("rideHud");
const rideHint = $("rideHint");
async function loadRideSounds(): Promise<RideSounds> {
  const ctx = audioListener.context;
  const decode = async (f: string) => {
    const b = await fetchGameFile(`sounds/${f}`);
    if (!b) return undefined;
    try {
      return await ctx.decodeAudioData(b.slice(0));
    } catch {
      return undefined;
    }
  };
  const [roll, bell, brake] = await Promise.all(["tram1.wav", "tram2.1.wav", "tram3.2.wav"].map(decode));
  return { ctx, destination: carBusNode(), roll, bell, brake };
}
function updateRideUi() {
  rideBtn.hidden = !transit?.count;
  rideBtn.classList.toggle("on", !!ride);
  rideBtn.textContent = ride ? "Vystoupit (T)" : "Svézt se tramvají (T)";
  rideHud.hidden = rideHint.hidden = !ride;
}
async function startRide() {
  const m = current;
  if (!m || !transit?.count || ride) return;
  stopCutscene();
  if (walker) stopWalking();
  if (driver) {
    parked = driver;
    driver = null;
    updateDriveUi();
  }
  flight = null;
  const local = m.root.worldToLocal(camera.position.clone());
  const i = transit.nearest(local);
  if (i < 0) return;
  void audioListener.context.resume();
  rideSounds ??= loadRideSounds();
  const snd = await rideSounds;
  if (current !== m || ride) return;
  ride = new Ride(transit, i, controls, snd);
  updateRideUi();
}
function stopRide(exit = true) {
  if (!ride) return;
  if (exit) camera.position.copy(ride.exitPoint(new THREE.Vector3()));
  ride.dispose();
  ride = null;
  updateRideUi();
}
function updateRideHud() {
  const v = ride?.vehicle;
  if (!ride || !v || !transit) return;
  const what = v.kind === 1 ? "nadzemka" : "tramvaj";
  const next = transit.nextStop(ride.index);
  const where = v.wait > 0 ? `stojí na zastávce (${Math.ceil(v.wait)} s)` : next !== null ? `zastávka za ${Math.round(next)} m` : "";
  const text = `${what} ${v.name} · ${Math.round(v.speed * 3.6)} km/h${where ? ` · ${where}` : ""} · ${seatName(ride.seat, v.kind)}`;
  if (rideHud.textContent !== text) rideHud.textContent = text;
}
rideBtn.addEventListener("click", () => {
  rideBtn.blur();
  if (ride) stopRide();
  else void startRide();
});
window.addEventListener("keydown", (e) => {
  const tag = (e.target as HTMLElement)?.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
  if (e.code === "KeyT") {
    if (ride) stopRide();
    else void startRide();
  } else if (ride && e.code === "KeyC") ride.nextSeat();
  else if (ride && e.code === "KeyN" && transit?.count) ride.switchTo((ride.index + 1) % transit.count);
});

const lightPool = new LightPool(16);
const lampsInput = $<HTMLInputElement>("lamps");
lampsInput.addEventListener("change", () => (lightPool.group.visible = lampsInput.checked && lightPool.intensity > 0.01));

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
// ---------- the mission's characters following their own scripts (scriptActors.ts) ----------
let scriptActors: ScriptActors | null = null;
// ---------- car lights at night (carLights.ts) ----------
const carLights = new CarLights();
// ---------- interiors hidden when nobody can see them (sectors.ts) ----------
let sectors: SectorCulling | null = null;
const sectorsInput = $<HTMLInputElement>("sectorCulling");
sectorsInput.checked = localStorage.getItem("sectorCulling") !== "0";
sectorsInput.addEventListener("change", () => {
  localStorage.setItem("sectorCulling", sectorsInput.checked ? "1" : "0");
  if (sectors) sectors.enabled = sectorsInput.checked;
});
/** 0 day … 1 night (from the time of day: when the street lamps shine) */
let nightLevel = 0;
const carLightsInput = $<HTMLInputElement>("carLights");
carLightsInput.checked = localStorage.getItem("carLights") !== "0";
carLightsInput.addEventListener("change", () => localStorage.setItem("carLights", carLightsInput.checked ? "1" : "0"));
// ---------- particle effects of the mission (particles.ts) ----------
let particles: MissionParticles | null = null;
const particlesInput = $<HTMLInputElement>("particles");
particlesInput.checked = localStorage.getItem("particles") === "1";
particlesInput.addEventListener("change", () => {
  localStorage.setItem("particles", particlesInput.checked ? "1" : "0");
  if (particles) particles.group.visible = particlesInput.checked;
});
const morphsInput = $<HTMLInputElement>("randomMorphs");
morphsInput.checked = localStorage.getItem("randomMorphs") !== "0";
morphsInput.addEventListener("change", () => localStorage.setItem("randomMorphs", morphsInput.checked ? "1" : "0"));
// ---------- dynamic shadows of cars and people (shadows.ts, models/*.6ds) ----------
let shadows: Shadows | null = null;
const shadowsInput = $<HTMLInputElement>("shadows");
shadowsInput.checked = localStorage.getItem("shadows") === "1";
shadowsInput.addEventListener("change", () => localStorage.setItem("shadows", shadowsInput.checked ? "1" : "0"));
const _sunDir = new THREE.Vector3();
function updateShadows() {
  const m = current;
  if (!shadows || !m) return;
  shadows.enabled = shadowsInput.checked;
  if (!shadows.enabled) return void shadows.update(null, 0, []);
  // the strongest directional light of the mission = the sun (lights hang under the root, aimed at its origin)
  let best: THREE.DirectionalLight | null = null;
  let lum = 0;
  for (const d of m.globalLight.directionals) {
    const c = d.light.color;
    const l = Math.max(c.r, c.g, c.b) * (d.light.intensity / Math.PI);
    if (d.light.visible && l > lum) {
      lum = l;
      best = d.light;
    }
  }
  const sun = best ? best.getWorldPosition(_sunDir).negate() : null;
  const cars: { tpl: ModelTemplate; matrix: THREE.Matrix4 }[] = [...(ambient?.movingCars ?? [])];
  for (const d of [driver, parked]) if (d) cars.push({ tpl: d.car.tpl, matrix: d.car.group.matrix });
  shadows.update(sun, Math.min(1, lum * 1.5) * (1 - 0.8 * nightLevel), cars);
}
const _camLocal = new THREE.Vector3();
const _pumpCar = new THREE.Vector3();
function updateCarLights() {
  const m = current;
  if (!m) return;
  if (carLights.group.parent !== m.root) m.root.add(carLights.group);
  const player = driver ? { tpl: driver.car.tpl, matrix: driver.car.group.matrix } : null;
  const broken = (p: THREE.Vector3) => !!driver?.car.bodies.some((b) => b.glass.some((g) => g.lamp && g.broken && g.centre.distanceTo(p) < 0.6));
  carLights.update(carLightsInput.checked ? nightLevel : 0, ambient?.movingCars ?? [], player, m.root.worldToLocal(_camLocal.copy(camera.position)), broken);
}
const scriptActorsInput = $<HTMLInputElement>("scriptActors");
scriptActorsInput.checked = localStorage.getItem("scriptActors") !== "0";
scriptActorsInput.addEventListener("change", () => {
  localStorage.setItem("scriptActors", scriptActorsInput.checked ? "1" : "0");
  if (current) void spawnPeople(current).then(() => (ambientStatus.textContent = describeAmbient()));
});
const actorSub = $("actorSub");
/** show / hide a map object by name (scripts: frm_seton) */
function setMapObjectVisible(name: string, visible: boolean) {
  const m = current;
  if (!m) return;
  const n = name.toLowerCase();
  let hit = false;
  for (const b of m.batches)
    b.placements.forEach((p, i) => {
      if (p.name.toLowerCase() === n) {
        b.setHidden(i, !visible);
        hit = true;
      }
    });
  if (hit) m.refreshHidden();
}
let pumps: Pumps | null = null;
async function spawnPeople(m: LoadedMission) {
  for (const c of scenePeople) c.dispose();
  pumps?.dispose();
  pumps = null;
  scriptActors = null;
  actorSub.textContent = "";
  scenePeople = await spawnScenePeople(m.people, m.layers.objects);
  if (m.skinnedProps.length) {
    const p = new Pumps();
    await p.init(m, scenePeople, m.layers.objects);
    p.onServe = () => (status.textContent = "Pumpař tankuje…");
    if (current === m) pumps = p;
    else p.dispose();
  }
  if (!scriptActorsInput.checked || current !== m) return;
  const defs = m.people.flatMap((p, i) => (p.script && scenePeople[i] ? [{ name: p.placement.name, ch: scenePeople[i], script: p.script }] : []));
  if (!defs.length) return;
  const [check, texts] = await Promise.all([fetchGameFile(`missions/${m.name}/check.bin`), loadSubtitles()]);
  if (current !== m) return;
  const sa = new ScriptActors(defs, {
    points: check ? parseCheckBin(check) : null,
    texts,
    setFrameVisible: setMapObjectVisible,
    // voices play with the ambient sounds switch; lip-sync always
    speak: (ch, id) => speak(soundsInput.checked ? audioListener : null, ch.root, id, Number(soundVol.value)),
  });
  await sa.start();
  if (current === m) scriptActors = sa;
}
const ambientStatus = $("ambientStatus");
const describeAmbient = () => {
  if (!ambient) return "";
  const { pedestrians, cars } = ambient.defs;
  const trams = transit?.count ? ` Po kolejích jezdí ${transit.count} tramvají a vlaků nadzemky.` : "";
  const sig = lamps?.traffic?.count ? ` ${lamps.traffic.count} křižovatek má semafory (${lamps.count} sloupů).` : "";
  const mv = movers;
  const extra = mv
    ? [mv.clocks && `${mv.clocks}× hodiny s ručičkami (jdou podle času dne)`, mv.planes && `${mv.planes}× letadlo`, mv.wagons && `${mv.wagons}× vagón (dá se odtlačit autem)`, animatedObjects?.count && `${animatedObjects.count}× animovaný objekt (větrníky, vlajky, plameny…)`, props?.count && `${props.count}× volný předmět (bedny, zábradlí, schránky – dají se rozházet autem nebo kopnout)`].filter(Boolean).join(", ")
    : "";
  const scr = scriptActors?.count ? ` ${scriptActors.count} postav mise hraje podle svých skriptů (${scriptActors.running} ještě běží).` : "";
  return `Mise má ${pedestrians.length} typů chodců a ${cars.length} typů aut.${trams}${sig}${extra ? ` Navíc: ${extra}.` : ""}${scr}`;
};
$("ambientSpawn").addEventListener("click", async () => {
  if (!ambient || !current) return;
  ambientStatus.textContent = "rozmisťuji…";
  const local = current.root.worldToLocal(camera.position.clone());
  ambientStatus.textContent = await ambient.spawn(local, 250, 80, 30);
});
let movers: Movers | null = null;
let animatedObjects: AnimatedObjects | null = null;
let props: Props | null = null;
const _carPos = new THREE.Vector3();
const _carDir = new THREE.Vector3();
let followPlane = false;
const planesRow = $("planesRow");
const planesBtn = $<HTMLButtonElement>("planesBtn");
const planeFollow = $<HTMLButtonElement>("planeFollow");
function updatePlanesUi() {
  planesRow.hidden = !movers?.planes;
  planesBtn.textContent = movers?.flying ? "Přistát (zpět na místo)" : "Vzlétnout letadla";
  planeFollow.classList.toggle("on", followPlane);
  planeFollow.disabled = !movers?.flying;
}
planesBtn.addEventListener("click", () => {
  planesBtn.blur();
  void audioListener.context.resume();
  if (!movers?.togglePlanes()) followPlane = false;
  updatePlanesUi();
});
planeFollow.addEventListener("click", () => {
  planeFollow.blur();
  followPlane = !followPlane && !!movers?.flying;
  updatePlanesUi();
});
window.addEventListener("keydown", (e) => {
  if (followPlane && ["Escape", "KeyW", "KeyA", "KeyS", "KeyD"].includes(e.code)) {
    followPlane = false;
    updatePlanesUi();
  }
});
const _planePos = new THREE.Vector3();
const _planeFwd = new THREE.Vector3();
/** chase camera behind the first flying plane; false when there is none */
function followPlaneCamera(dt: number): boolean {
  if (!movers?.flyingPlane(_planePos, _planeFwd)) return false;
  const want = _planePos.clone().addScaledVector(_planeFwd, -32).add(new THREE.Vector3(0, 9, 0));
  camera.position.lerp(want, Math.min(1, dt * 3));
  controls.lookAt(_planePos);
  return true;
}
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
renderer.domElement.addEventListener("pointerdown", (e) => {
  downAt = { x: e.clientX, y: e.clientY };
  // with the mouse locked the button fires right away (and keeps firing an automatic weapon)
  if (walker && shooting.weapon >= 0 && e.button === 0 && controls.locked) shooting.trigger(true);
});
window.addEventListener("pointerup", () => shooting.trigger(false));
renderer.domElement.addEventListener("pointerup", (e) => {
  if (!downAt || controls.locked || e.button !== 0) return;
  const moved = Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y);
  downAt = null;
  if (moved > 4) return;
  if (walker && shooting.weapon >= 0) {
    // a click (not a drag-look) shoots while a weapon is drawn
    shooting.trigger(true);
    shooting.trigger(false);
    return;
  }
  const r = renderer.domElement.getBoundingClientRect();
  pickAt(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1));
});
window.addEventListener("keydown", (e) => {
  if ((e.target as HTMLElement)?.tagName === "INPUT") return;
  if (e.code === "KeyI" && (e.target as HTMLElement)?.tagName !== "INPUT") pickAt(new THREE.Vector2(0, 0));
  if (e.code === "Escape" && !controls.locked) inspector.clear();
});
document.addEventListener("pointerlockchange", () => ($("crosshair").hidden = !controls.locked && shooting.weapon < 0));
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
  if (carBus) carBus.gain.value = Number(soundVol.value);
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

// ---------- smooth time of day ----------
let tod: TimeOfDay | null = null;
let hour = 12;
let todPlaying = false;
const hourInput = $<HTMLInputElement>("hour");
const hourLabel = $("hourLabel");
const todPlayBtn = $<HTMLButtonElement>("todPlay");
const todSwitch = $<HTMLInputElement>("todSwitch");
function applyHour() {
  hourInput.value = String(hour);
  hourLabel.textContent = formatHour(hour);
  nightLevel = current && current.daylight < 0.5 ? 1 : 0;
  if (!tod || !current) return;
  const st = tod.apply(hour);
  SKY.copy(st.fogColor);
  skyScene.background = SKY;
  fogNearPct = Math.min(st.fogNear, 0.9);
  fogFarPct = Math.max(st.fogFar, fogNearPct + 0.05);
  applyFar();
  lightPool.intensity = st.lamps;
  nightLevel = st.lamps;
  lightPool.group.visible = lampsInput.checked && st.lamps > 0.01;
  todLabel.textContent = st.dayness > 0.85 ? "den" : st.dayness > 0.15 ? (sunRising() ? "svítání" : "soumrak") : "noc";
  return st;
}
const sunRising = () => hour > 3 && hour < 12;
hourInput.addEventListener("input", () => {
  hour = Number(hourInput.value);
  applyHour();
});
// on release: in a day/night pair, switch to the other map when the light says so (lit windows, night lightmaps)
hourInput.addEventListener("change", () => maybeSwitchMap());
function maybeSwitchMap() {
  if (!tod || !current || !todSwitch.checked || !tod.counterpartName) return;
  const st = applyHour();
  if (!st) return;
  if ((tod.nativeIsDay && st.dayness < 0.3) || (!tod.nativeIsDay && st.dayness > 0.7)) {
    missionSelect.value = tod.counterpartName;
    void open(tod.counterpartName, true, true);
  }
}
$("todReset").addEventListener("click", () => {
  if (!tod) return;
  hour = tod.nativeHour;
  applyHour();
});
todPlayBtn.addEventListener("click", () => {
  todPlaying = !todPlaying;
  todPlayBtn.textContent = todPlaying ? "❚❚" : "▶";
  todPlayBtn.classList.toggle("on", todPlaying);
  if (!todPlaying) maybeSwitchMap();
});

async function open(name: string, keepCamera = false, keepHour = false) {
  // the game's loading screen (not for the day / night swap of the same place)
  if (!keepCamera) void loadSubtitles().then((t) => loadScreen.show(name, t));
  stopCutscene();
  stopRide(false);
  stopWalking();
  disposeCars();
  tod?.dispose();
  tod = null;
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
    tod = new TimeOfDay(m, counterpart(m.name));
    $("todSwitchRow").hidden = !tod.counterpartName;
    if (!keepHour) hour = tod.nativeHour;
    applyHour();
    void tod.loadCounterpart().then(() => {
      if (current === m) applyHour();
    });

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
    fillCutscenes(m);
    doors?.dispose();
    doors = new Doors(m.doors);
    m.layers.scene4ds.add(doors.group);
    bridgesBtn.hidden = !doors.bridgeCount;
    bridgesBtn.textContent = "Zvednout mosty";
    doors.onSound = (file, at) => void sounds?.playOneShot(file, m.root.localToWorld(at.clone()));
    transit?.dispose();
    transit = new Transit(m);
    await transit.init(m.vehicles);
    updateRideUi();
    movers?.dispose();
    movers = new Movers(m);
    await movers.init(m.movers, audioListener);
    animatedObjects?.dispose();
    animatedObjects = new AnimatedObjects(m.layers.objects);
    animatedObjects.init(m.animated);
    props?.dispose();
    props = new Props(m.layers.objects);
    props.init(m.props, null);
    followPlane = false;
    updatePlanesUi();
    sectors = new SectorCulling(m);
    sectors.enabled = sectorsInput.checked;
    particles?.dispose();
    particles = new MissionParticles(m.root);
    particles.group.visible = particlesInput.checked;
    await particles.load(m.name).catch((e) => console.warn("particles", e));
    shadows?.dispose();
    shadows = new Shadows(m.root);
    shooting.holes.clear();
    // parked cars of the mission (not the trams / trains)
    const moving = new Set(m.vehicles.map((v) => v.placement));
    void shadows.setStaticCars(m.placements.filter((p) => /00\.4ds$/i.test(p.model) && !moving.has(p)).map((p) => ({ model: p.model, matrix: p.matrix })));
    await spawnPeople(m);
    ambientStatus.textContent = describeAmbient();
    for (const el of document.querySelectorAll<HTMLInputElement>("[data-debug]")) if (el.checked) void debug.setVisible(el.dataset.debug as never, true);
    isolated = false;
    runSearch();
    status.textContent = `${name} načteno za ${((performance.now() - t0) / 1000).toFixed(1)} s${vanillaData ? " · originální data hry" : ""}`;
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
    loadScreen.hide();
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
  // chapter titles from load.def (Prolog, Uprchlík…) next to the folder names
  void Promise.all([loadScreens(), loadSubtitles()]).then(([defs, texts]) => {
    for (const o of missionSelect.options) {
      const t = texts.get(defs.get(o.value)?.title ?? 0);
      if (t) o.textContent = `${o.value} – ${t}`;
    }
  });
  const [hashName, view] = decodeURIComponent(location.hash.slice(1)).toLowerCase().split("@");
  const wanted = hashName ?? "";
  const first = missions.includes(wanted) ? wanted : missions.includes("freeride") ? "freeride" : missions[0];
  missionSelect.value = first;
  await open(first);
  // "#mission@x,y,z,yaw,pitch": Mafia coordinates (z = -three z) and degrees, see the view link button
  const v = view?.split(",").map(Number);
  if (first === wanted && v?.length === 5 && v.every(Number.isFinite)) {
    camera.position.set(v[0], v[1], -v[2]);
    controls.setAngles(THREE.MathUtils.degToRad(v[3]), THREE.MathUtils.degToRad(v[4]));
    location.hash = `${first}@${view}`;
  }
}
init();

$("viewLink").addEventListener("click", () => {
  const p = camera.position;
  const a = controls.angles;
  const deg = (r: number) => THREE.MathUtils.radToDeg(r).toFixed(1);
  location.hash = `${missionSelect.value}@${p.x.toFixed(2)},${p.y.toFixed(2)},${(-p.z).toFixed(2)},${deg(a.yaw)},${deg(a.pitch)}`;
  void navigator.clipboard?.writeText(location.href);
});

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
  } else if (cutscene) {
    if (!cutscene.update(dt)) stopCutscene();
    else {
      cutscene.applyCamera(camera);
      updateCutsceneBar();
    }
  } else if (ride) {
    /* camera placed after transit.update below */
  } else if (driver) driver.update(dt);
  else if (followPlane && !walker) {
    if (!followPlaneCamera(dt)) {
      followPlane = false;
      updatePlanesUi();
    }
  }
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
  if (ambient) {
    // pedestrians jump out of the way of the player's car (mission space: z mirrored)
    ambient.playerCar = driver ? { pos: _carPos.set(driver.pos.x, driver.pos.y, -driver.pos.z), dir: _carDir.set(Math.sin(driver.heading), 0, -Math.cos(driver.heading)), speed: driver.speed, half: driver.length / 2 } : null;
  }
  ambient?.update(dt);
  if (ambient && driver) {
    const hits = ambient.takeHits();
    if (hits) {
      driver.speed *= Math.pow(0.85, hits);
      carAudio.get(driver)?.crash(Math.min(6, Math.abs(driver.speed)), false);
      status.textContent = `Sražený chodec (${ambient.knocked}× sraženo, ${ambient.dodged}× uskočil).`;
    }
  }
  updateCarAudio();
  sounds?.update(dt);
  music?.update();
  rain?.update(dt, camera);
  if (todPlaying && tod) {
    hour = (hour + (dt * 24) / 120) % 24;
    applyHour();
  }
  transit?.update(dt);
  movers?.update(dt, hour, driver ? { pos: driver.pos, heading: driver.heading, speed: driver.speed } : null);
  animatedObjects?.update(dt);
  if (current?.randomMorphs) {
    current.randomMorphs.enabled = morphsInput.checked;
    current.randomMorphs.update(dt);
  }
  if (props?.count && (driver || walker)) {
    const keep = props.update(dt, driver ? { pos: driver.pos, heading: driver.heading, speed: driver.speed, length: driver.length } : null, walker ? walker.pos : null);
    if (driver && keep < 1) driver.speed *= keep;
  }
  if (driver && movers?.wagons) {
    if (!ambient) driver.obstacles.length = 0;
    movers.circles(driver.obstacles, driver.pos);
  }
  if (ride && !cutscene && !flight) {
    ride.update(camera, dt);
    camera.updateMatrixWorld();
    updateRideHud();
  }
  lamps?.update(Math.min(dt, 0.1));
  if (doors?.count && current) {
    doors.update(dt, current.root.worldToLocal(viewerLocal.copy(camera.position)));
    if (ambient) ambient.blockers = doors.bridgeCount ? doors.raisedBridges() : [];
  }
  if (scriptActors && !cutscene) {
    scriptActors.update(dt);
    const sub = current ? scriptActors.subtitle(current.root.worldToLocal(viewerLocal.copy(camera.position))) : "";
    if (actorSub.textContent !== sub) actorSub.textContent = sub;
  }
  updateCarLights();
  updateShadows();
  if (walker) shooting.update(dt);
  if (particles) {
    particles.light = 1 - 0.65 * nightLevel;
    particles.update(dt, camera);
  }
  if (pumps && current) pumps.update(Math.min(dt, 0.1), driver ? { pos: _pumpCar.set(driver.pos.x, driver.pos.y, -driver.pos.z), speed: driver.speed } : null);
  sectors?.update(camera);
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
    if (driver)
      driveSpeed.textContent =
        `${driver.kmh.toFixed(0)} km/h · ${driver.gear === -1 ? "R" : `${driver.gear}. st.`}` +
        (driver.engineDead ? " · motor odešel (O)" : driver.damage > 0.5 ? ` · škoda ${driver.damage.toFixed(0)} %` : "");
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
Object.assign(window as unknown as Record<string, unknown>, { viewer: { THREE, scene, camera, controls, renderer, inspector, pickAt, minimap, perf, get walker() { return walker; }, get driver() { return driver; }, get parked() { return parked; }, get mission() { return current; }, get sounds() { return sounds; }, get music() { return music; }, get rain() { return rain; }, get tod() { return tod; }, setHour(h: number) { hour = h; applyHour(); }, get transit() { return transit; }, get doors() { return doors; }, get lamps() { return lamps; }, get ambient() { return ambient; }, carAudio, vehicles, get cutscene() { return cutscene; }, get ride() { return ride; }, get movers() { return movers; }, get animatedObjects() { return animatedObjects; }, get props() { return props; }, get scriptActors() { return scriptActors; }, carLights, get nightLevel() { return nightLevel; }, get sectors() { return sectors; }, get pumps() { return pumps; }, shooting, get shadows() { return shadows; }, get particles() { return particles; } } });
