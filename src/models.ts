// Single-model viewer: browse every .4ds model, switch LODs, inspect frames/materials, export to glTF.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { loadModel, loadRawTexture, setTextureSupport, type ModelTemplate } from "./world/assets.ts";
import { FrameType, VisualType } from "./formats/fourds.ts";
import { exportGlb } from "./world/exportGltf.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- renderer ----------
const view = $("view");
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
view.appendChild(renderer.domElement);
setTextureSupport(renderer, localStorage.getItem("useBaked") !== "0");
const scene = new THREE.Scene();
const DARK = new THREE.Color(0x1c1e22);
const LIGHT = new THREE.Color(0xb8c4d0);
scene.background = DARK;
const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 5000);
camera.position.set(4, 3, 6);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
scene.add(new THREE.HemisphereLight(0xffffff, 0x666666, 2.4));
const sun = new THREE.DirectionalLight(0xffffff, 1.6);
sun.position.set(5, 10, 7);
scene.add(sun);
const grid = new THREE.GridHelper(20, 20, 0x666666, 0x333333);
scene.add(grid);

function resize() {
  const w = view.clientWidth;
  const h = view.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / Math.max(h, 1);
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(view);
resize();

// ---------- model list ----------
let all: [string, number][] = [];
let shown: [string, number][] = [];
let currentName = "";
const listEl = $("models");
const filterEl = $<HTMLInputElement>("filter");

function renderList() {
  const q = filterEl.value.trim().toLowerCase();
  let test: (n: string) => boolean;
  if (q.includes("*")) {
    const re = new RegExp("^" + q.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "(\\.4ds)?$");
    test = (n) => re.test(n);
  } else test = (n) => n.includes(q);
  shown = all.filter(([n]) => test(n));
  $("count").textContent = `${shown.length} z ${all.length} modelů`;
  listEl.replaceChildren(
    ...shown.slice(0, 4000).map(([n, size]) => {
      const li = document.createElement("li");
      li.dataset.name = n;
      li.innerHTML = `<span></span><small>${size < 10240 ? (size / 1024).toFixed(1) : (size / 1024).toFixed(0)} kB</small>`;
      li.firstElementChild!.textContent = n.replace(/\.4ds$/, "");
      if (n === currentName) li.classList.add("sel");
      return li;
    }),
  );
}
filterEl.addEventListener("input", renderList);
listEl.addEventListener("click", (e) => {
  const li = (e.target as HTMLElement).closest("li");
  if (li?.dataset.name) void show(li.dataset.name);
});
window.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  if ((e.target as HTMLElement).tagName === "SELECT") return;
  e.preventDefault();
  const i = shown.findIndex(([n]) => n === currentName);
  const next = shown[Math.max(0, Math.min(shown.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
  if (next) void show(next[0]);
});

// ---------- display ----------
const root = new THREE.Group();
root.scale.z = -1; // LS3D is left-handed (same as the map viewer)
scene.add(root);
let tpl: ModelTemplate | null = null;
const lodSel = $<HTMLSelectElement>("lodSel");
const wire = $<HTMLInputElement>("wire");

function rebuild() {
  root.clear();
  if (!tpl) return;
  const lod = Number(lodSel.value);
  let tris = 0;
  let verts = 0;
  for (const part of tpl.parts) {
    const l = part.lods[Math.min(lod, part.lods.length - 1)];
    if (!l) continue;
    const mesh = new THREE.Mesh(l.geometry, l.materials.length === 1 ? l.materials[0] : l.materials);
    mesh.name = part.name;
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(part.matrix);
    root.add(mesh);
    tris += (l.geometry.index?.count ?? 0) / 3;
    verts += l.geometry.attributes.position.count;
  }
  for (const m of materialsOf()) (m as THREE.MeshLambertMaterial).wireframe = wire.checked;
  $("lodStats").textContent = `${tris.toLocaleString("cs")} trojúhelníků, ${verts.toLocaleString("cs")} vrcholů`;
}

function materialsOf(): Set<THREE.Material> {
  const s = new Set<THREE.Material>();
  root.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    if (m) for (const x of Array.isArray(m) ? m : [m]) s.add(x);
  });
  return s;
}

function frameCamera() {
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const r = Math.max(size.length() / 2, 0.1);
  const dist = r / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) * 1.05;
  camera.near = Math.max(dist / 1000, 0.005);
  camera.far = dist * 50;
  camera.updateProjectionMatrix();
  controls.target.copy(center);
  camera.position.copy(center).add(new THREE.Vector3(0.8, 0.45, -1).normalize().multiplyScalar(dist));
  controls.update();
  const g = Math.pow(10, Math.ceil(Math.log10(Math.max(size.x, size.z, 1))));
  grid.scale.setScalar(g / 20);
  grid.position.set(center.x, box.min.y, center.z);
}

const FRAME_NAMES: Record<number, string> = Object.fromEntries(Object.entries(FrameType).map(([k, v]) => [v, k]));
const VISUAL_NAMES: Record<number, string> = Object.fromEntries(Object.entries(VisualType).map(([k, v]) => [v, k]));
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

async function show(name: string) {
  currentName = name;
  location.hash = encodeURIComponent(name.replace(/\.4ds$/, ""));
  for (const li of listEl.querySelectorAll("li")) li.classList.toggle("sel", li.dataset.name === name);
  listEl.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  $("title").textContent = name;
  $("details").textContent = "načítám…";
  const t = await loadModel(`models/${name}`);
  if (currentName !== name) return; // user moved on
  tpl = t;
  if (!t) {
    root.clear();
    $("details").textContent = "Model se nepodařilo načíst (viz konzole).";
    return;
  }
  const maxLods = Math.max(1, ...t.parts.map((p) => p.lods.length));
  lodSel.replaceChildren(...Array.from({ length: maxLods }, (_, i) => new Option(i === 0 ? "0 (nejvyšší)" : String(i), String(i))));
  renderDetails(t);
  rebuild();
  frameCamera();
}

function renderDetails(t: ModelTemplate) {
  const raw = t.raw;
  const byType = new Map<string, number>();
  for (const f of raw.frames) {
    const k = f.type === FrameType.Visual ? `Visual/${VISUAL_NAMES[f.visualType] ?? f.visualType}` : (FRAME_NAMES[f.type] ?? String(f.type));
    byType.set(k, (byType.get(k) ?? 0) + 1);
  }
  const box = new THREE.Box3();
  for (const p of t.parts) {
    const g = p.lods[0]?.geometry;
    if (g?.boundingBox) box.union(g.boundingBox.clone().applyMatrix4(p.matrix));
  }
  const size = box.isEmpty() ? null : box.getSize(new THREE.Vector3());
  const lodDist = t.parts
    .find((p) => p.lods.length > 1)
    ?.lods.map((l) => (Number.isFinite(l.maxDistSq) ? `${Math.sqrt(l.maxDistSq).toFixed(0)} m` : "∞"))
    .join(" / ");
  const textures = new Set<string>();
  for (const m of raw.materials) for (const x of [m.diffuseTexture, m.opacityTexture, m.envTexture]) if (x) textures.add(x);

  const tree = raw.frames
    .map((f) => {
      let depth = 0;
      for (let p = f.parentId; p && depth < 12; p = raw.frames.find((x) => x.index === p)?.parentId ?? 0) depth++;
      const kind = f.type === FrameType.Visual ? VISUAL_NAMES[f.visualType] : FRAME_NAMES[f.type];
      const lods = f.lods?.length ? ` · ${f.lods.length} LOD` : "";
      return `<li style="margin-left:${depth * 10}px">${esc(f.name || "(bez jména)")} <small>${kind ?? f.type}${lods}</small></li>`;
    })
    .join("");

  $("details").innerHTML = `
    <table>
      <tr><th>verze 4DS</th><td>${raw.version}</td></tr>
      <tr><th>framy</th><td>${raw.frames.length} (${[...byType].map(([k, v]) => `${k}×${v}`).join(", ")})</td></tr>
      <tr><th>vykreslené části</th><td>${t.parts.length}</td></tr>
      <tr><th>LOD</th><td>${lodDist ?? "jen jeden"}</td></tr>
      <tr><th>aktuální LOD</th><td id="lodStats"></td></tr>
      <tr><th>rozměr</th><td>${size ? `${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)} m` : "–"}</td></tr>
      <tr><th>materiály</th><td>${raw.materials.length}</td></tr>
      <tr><th>záře (glow)</th><td>${t.glows.length}</td></tr>
      <tr><th>animace</th><td>${raw.hasAnimation ? "ano" : "ne"}</td></tr>
    </table>
    <h3>Textury (${textures.size})</h3>
    <div class="tex" id="texPreview"></div>
    <ul>${[...textures].map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
    <h3>Framy</h3>
    <ul>${tree}</ul>`;
  void previewTextures([...textures]);
}

async function previewTextures(names: string[]) {
  const box = $("texPreview");
  for (const n of names.slice(0, 24)) {
    const tex = await loadRawTexture(n, false);
    const img = tex?.image as { data: Uint8Array; width: number; height: number } | undefined;
    if (!img?.data || !box.isConnected) continue;
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    c.title = `${n} (${img.width}×${img.height})`;
    c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0);
    box.append(c);
  }
}

lodSel.addEventListener("change", rebuild);
wire.addEventListener("change", rebuild);
$<HTMLInputElement>("grid").addEventListener("change", (e) => (grid.visible = (e.target as HTMLInputElement).checked));
$<HTMLInputElement>("light").addEventListener("change", (e) => (scene.background = (e.target as HTMLInputElement).checked ? LIGHT : DARK));
const spin = $<HTMLInputElement>("spin");
$("copyName").addEventListener("click", () => void navigator.clipboard?.writeText(currentName));
$("exportGlb").addEventListener("click", async () => {
  if (!tpl) return;
  const btn = $<HTMLButtonElement>("exportGlb");
  btn.disabled = true;
  try {
    await exportGlb(root, currentName.replace(/\.4ds$/i, ""));
  } catch (e) {
    alert(`Export selhal: ${(e as Error).message}`);
  } finally {
    btn.disabled = false;
  }
});

// ---------- loop ----------
const timer = new THREE.Timer();
renderer.setAnimationLoop((t) => {
  timer.update(t);
  const dt = timer.getDelta();
  if (spin.checked) root.rotation.y += dt * 0.5;
  controls.update();
  renderer.render(scene, camera);
});

// ---------- start ----------
(async () => {
  const res = await fetch("/game-api/models");
  all = res.ok ? await res.json() : [];
  const fromHash = decodeURIComponent(location.hash.slice(1)).toLowerCase();
  renderList();
  const first = all.find(([n]) => n === `${fromHash}.4ds`)?.[0] ?? all[0]?.[0];
  if (fromHash) filterEl.value = "";
  if (first) await show(first);
})();
(window as unknown as Record<string, unknown>).modelViewer = { THREE, scene, camera, controls, root, show, frameCamera };
