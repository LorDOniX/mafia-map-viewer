// Prepares everything the viewer loads into one folder – run once after installing, again after
// changing game files or mods:
//
//   npm run data                         (game folder = parent of this project)
//   npm run data -- --seconds 150        (stop after ~150 s; the next run continues)
//   MAFIA_DIR="D:\Games\Mafia" npm run data
//
// Steps (each one skips work that is already done):
//   1. extract the DTA archives the viewer needs (A1 missions, A2 models, A6 textures, a8 patch on top)
//      into <game>/extracted
//   2. merge with loose game files (maps/, models/, missions/ in the game folder win, like in the game)
//      into <game>/viewer-data with lower-case names (hard links where possible → no extra disk space)
//   3. bake textures for the GPU: BMP → BC1 + mipmaps (.btx, .ck.btx for colour-keyed use)
//   4. check every mission's dependencies, write manifest.json + report.txt
//
// Resulting structure (the dev server serves only this folder once manifest.json exists):
//   viewer-data/manifest.json                      missions, models, statistics
//   viewer-data/report.txt                         missing models / textures per mission
//   viewer-data/missions/<mission>/scene2.bin      objects, lights, hierarchy
//                                 /cache.bin       static buildings
//                                 /scene.4ds       terrain + city base
//                                 /check.bin       AI paths (walkers, cars)
//                                 /road.bin        crossroads
//                                 /tree.klz        collisions
//   viewer-data/models/<name>.4ds                  all models
//   viewer-data/maps/<name>.bmp                    original textures (fallback, previews, glTF export)
//   viewer-data/maps/<name>.btx / .ck.btx          GPU-ready textures
//
// The game data stays copyrighted – keep viewer-data local, never publish it.
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { extractArchive } from "./dta.ts";
import { decodeBMP } from "../src/formats/bmp.ts";
import { encodeBtx } from "../src/formats/btx.ts";
import { parse4DS, MtlFlag } from "../src/formats/fourds.ts";
import { parseScene2, parseCacheBin, ObjectType } from "../src/formats/scene2.ts";

const gameDir = resolve(process.env.MAFIA_DIR ?? "..");
const extracted = resolve(process.env.MAFIA_EXTRACTED ?? join(gameDir, "extracted"));
const out = resolve(process.env.MAFIA_DATA ?? join(gameDir, "viewer-data"));
const oldBaked = join(gameDir, "baked"); // output of the earlier `npm run bake`, reused if present
const secIdx = process.argv.indexOf("--seconds");
const deadline = secIdx > 0 ? Date.now() + Number(process.argv[secIdx + 1]) * 1000 : Infinity;
const t0 = Date.now();
const MISSION_FILES = ["scene2.bin", "cache.bin", "scene.4ds", "check.bin", "road.bin", "tree.klz"];

const list = (dir: string) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};
const ab = (b: Buffer) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const timeUp = () => Date.now() > deadline;
const secs = () => `${((Date.now() - t0) / 1000).toFixed(0)} s`;
let stopped = false;
function stop(where: string) {
  stopped = true;
  console.log(`\nČasový limit (${where}) – spusť znovu, pokračuje se tam, kde to skončilo.`);
}

// ---------- 1. DTA extraction ----------
function findArchive(name: string): string | null {
  for (const dir of [gameDir, join(gameDir, "data")])
    for (const n of list(dir)) if (n.toLowerCase() === name) return join(dir, n);
  return null;
}
const doneMarker = join(extracted, ".extract-done");
if (!existsSync(doneMarker)) {
  console.log("1/4 rozbaluji DTA archivy…");
  let complete = true;
  let missingArchive = false;
  for (const [file, what] of [
    ["a1.dta", "mise"],
    ["a2.dta", "modely"],
    ["a6.dta", "textury"],
  ]) {
    if (timeUp()) {
      complete = false;
      break;
    }
    const p = findArchive(file);
    if (!p) {
      console.warn(`  ! ${file} (${what}) nenalezen v ${gameDir} ani ${join(gameDir, "data")}`);
      missingArchive = true;
      continue;
    }
    extractArchive(p, extracted);
  }
  const patch = findArchive("a8.dta");
  if (complete && patch && !timeUp()) extractArchive(patch, extracted, undefined, true); // official patch overrides
  else if (patch) complete = false;
  if (complete && !missingArchive) writeFileSync(doneMarker, new Date().toISOString());
  else if (!complete) stop("rozbalování");
} else console.log("1/4 DTA už rozbalené (smaž extracted/.extract-done pro nové rozbalení)");

// ---------- 2. merge loose + extracted into viewer-data ----------
const roots = [gameDir, extracted]; // first hit wins
const sources = { missions: new Map<string, Map<string, string>>(), models: new Map<string, string>(), maps: new Map<string, string>() };
for (const root of roots) {
  for (const dir of list(root)) {
    const d = dir.toLowerCase();
    if (d === "models" || d === "maps") {
      const target = sources[d];
      const ext = d === "models" ? ".4ds" : ".bmp";
      for (const n of list(join(root, dir))) {
        const l = n.toLowerCase();
        if (l.endsWith(ext) && !target.has(l)) target.set(l, join(root, dir, n));
      }
    } else if (d === "missions") {
      for (const m of list(join(root, dir))) {
        const ml = m.toLowerCase();
        let files = sources.missions.get(ml);
        for (const n of list(join(root, dir, m))) {
          const l = n.toLowerCase();
          if (!MISSION_FILES.includes(l)) continue;
          if (!files) sources.missions.set(ml, (files = new Map()));
          if (!files.has(l)) files.set(l, join(root, dir, m, n));
        }
      }
    }
  }
}
for (const [m, files] of sources.missions) if (!files.has("scene2.bin")) sources.missions.delete(m);

let linked = 0;
let copied = 0;
function place(src: string, dst: string) {
  const s = statSync(src);
  if (existsSync(dst)) {
    const d = statSync(dst);
    if (d.ino === s.ino && d.ino !== 0) return; // already the same file (hard link)
    if (d.size === s.size && d.mtimeMs >= s.mtimeMs) return; // up to date copy
    copyFileSync(src, dst); // overwrite in place (no delete needed)
    copied++;
    return;
  }
  try {
    linkSync(src, dst);
    linked++;
  } catch {
    copyFileSync(src, dst);
    copied++;
  }
}
if (!stopped) {
  console.log(`2/4 slučuji do ${out}: ${sources.missions.size} misí, ${sources.models.size} modelů, ${sources.maps.size} textur…`);
  outer: for (const [m, files] of sources.missions) {
    mkdirSync(join(out, "missions", m), { recursive: true });
    for (const [n, src] of files) place(src, join(out, "missions", m, n));
    if (timeUp()) break outer;
  }
  for (const kind of ["models", "maps"] as const) {
    if (timeUp()) break;
    mkdirSync(join(out, kind), { recursive: true });
    let i = 0;
    for (const [n, src] of sources[kind]) {
      place(src, join(out, kind, n));
      if (++i % 500 === 0) process.stdout.write(`\r  ${kind}: ${i}/${sources[kind].size}`);
      if (timeUp()) break;
    }
    process.stdout.write("\n");
  }
  console.log(`  ${linked} propojeno, ${copied} zkopírováno (${secs()})`);
  if (timeUp()) stop("slučování");
}

// ---------- 3. model scan (colour-key textures + per-model texture lists for the report) ----------
interface ModelInfo {
  textures: string[];
  error?: string;
}
const scanFile = join(out, ".model-scan.json");
let scan: Record<string, ModelInfo & { mtime: number }> = {};
try {
  scan = JSON.parse(readFileSync(scanFile, "utf8"));
} catch {
  /* first run */
}
const colorKeyed = new Set<string>();
if (!stopped) {
  console.log("3/4 materiály modelů a textury pro GPU…");
  const scanModel = (key: string, path: string) => {
    const mtime = statSync(path).mtimeMs;
    const known = scan[key];
    if (known && known.mtime === mtime) return known;
    const info: ModelInfo & { mtime: number } = { textures: [], mtime };
    try {
      const m = parse4DS(ab(readFileSync(path)));
      const tex = new Set<string>();
      for (const mat of m.materials) {
        for (const t of [mat.diffuseTexture, mat.opacityTexture, mat.envTexture]) if (t) tex.add(t.toLowerCase());
        if (mat.flags & MtlFlag.ColorKey && mat.diffuseTexture) tex.add(`ck:${mat.diffuseTexture.toLowerCase()}`);
      }
      info.textures = [...tex];
    } catch (e) {
      info.error = (e as Error).message.replace(/[^\x20-\x7e]+/g, "?").slice(0, 80);
    }
    scan[key] = info;
    return info;
  };
  const toScan: [string, string][] = [...sources.models].map(([n, src]) => [`models/${n}`, src]);
  for (const [m, files] of sources.missions) {
    const s4 = files.get("scene.4ds");
    if (s4) toScan.push([`missions/${m}/scene.4ds`, s4]);
  }
  let scanned = 0;
  for (const [key, src] of toScan) {
    scanModel(key, src);
    if (++scanned % 250 === 0) process.stdout.write(`\r  materiály modelů: ${scanned}/${toScan.length}`);
    if (timeUp()) break;
  }
  writeFileSync(scanFile, JSON.stringify(scan)); // partial scans are kept and continued next run
  if (scanned < toScan.length) stop("čtení modelů");
  for (const info of Object.values(scan)) for (const t of info.textures) if (t.startsWith("ck:")) colorKeyed.add(t.slice(3));
}
if (!stopped) {
  let made = 0;
  let reused = 0;
  let failed = 0;
  let done = 0;
  let raw = 0;
  let gpu = 0;
  for (const [name, src] of sources.maps) {
    if (timeUp()) {
      stop("pečení textur");
      break;
    }
    done++;
    const srcTime = statSync(src).mtimeMs;
    for (const ck of colorKeyed.has(name) ? [false, true] : [false]) {
      const file = `${name}${ck ? ".ck" : ""}.btx`;
      const dst = join(out, "maps", file);
      if (existsSync(dst) && statSync(dst).mtimeMs >= srcTime) continue;
      const prev = join(oldBaked, "maps", file);
      if (existsSync(prev) && statSync(prev).mtimeMs >= srcTime) {
        place(prev, dst);
        reused++;
        continue;
      }
      let data: Uint8Array | null = null;
      try {
        const img = decodeBMP(ab(readFileSync(src)), ck);
        data = encodeBtx(img.data, img.width, img.height, ck);
        if (data) {
          raw += img.width * img.height * 4 * 1.33;
          gpu += data.length;
        }
      } catch {
        data = null;
      }
      if (data) made++;
      else failed++;
      // empty file = "cannot be compressed, use the BMP" (so it is not retried every run)
      writeFileSync(dst + ".part", data ?? new Uint8Array(0));
      renameSync(dst + ".part", dst);
    }
    if (done % 250 === 0) process.stdout.write(`\r  textury: ${done}/${sources.maps.size}`);
  }
  console.log(
    `\r  textury: ${done}/${sources.maps.size}, nově upečeno ${made}, převzato z baked/ ${reused}, ${failed} zůstane BMP` +
      (made ? `; VRAM ${(raw / 1048576).toFixed(0)} MB → ${(gpu / 1048576).toFixed(0)} MB` : "") +
      ` (${secs()})`,
  );
}

// ---------- 4. dependency check, manifest, report ----------
if (!stopped) {
  console.log("4/4 kontroluji závislosti misí…");
  const report: string[] = [];
  const missions: Record<string, { files: string[]; objects: number; buildings: number; models: number; missingModels: number; missingTextures: number }> = {};
  const texOf = (key: string) => (scan[key]?.textures ?? []).filter((t) => !t.startsWith("ck:"));
  const hasMap = (t: string) => sources.maps.has(t) || !t.endsWith(".bmp");
  let problems = 0;
  for (const [m, files] of [...sources.missions].sort((a, b) => a[0].localeCompare(b[0]))) {
    const need = new Set<string>();
    let objects = 0;
    let buildings = 0;
    try {
      const s2 = parseScene2(ab(readFileSync(files.get("scene2.bin")!)));
      for (const o of s2.objects)
        if (o.type === ObjectType.Model && o.model) {
          need.add(o.model.toLowerCase());
          objects++;
        }
      const cb = files.get("cache.bin");
      if (cb)
        for (const c of parseCacheBin(ab(readFileSync(cb))))
          for (const i of c.instances) {
            need.add(i.model.toLowerCase());
            buildings++;
          }
    } catch (e) {
      report.push(`${m}: scene2/cache nečitelné – ${(e as Error).message}`);
      problems++;
      continue;
    }
    const missingModels = [...need].filter((n) => !sources.models.has(n));
    const textures = new Set<string>(files.has("scene.4ds") ? texOf(`missions/${m}/scene.4ds`) : []);
    for (const n of need) for (const t of texOf(`models/${n}`)) textures.add(t);
    const missingTextures = [...textures].filter((t) => !hasMap(t));
    const brokenModels = [...need].filter((n) => scan[`models/${n}`]?.error);
    missions[m] = { files: [...files.keys()].sort(), objects, buildings, models: need.size, missingModels: missingModels.length, missingTextures: missingTextures.length };
    // cache/check/road/tree are optional (interiors and cut-scenes have none) → only in manifest.json
    if (!files.has("scene.4ds")) report.push(`${m}: chybí scene.4ds`);
    if (missingModels.length || missingTextures.length || brokenModels.length) {
      problems++;
      report.push(`${m}:`);
      if (missingModels.length) report.push(`  chybí modely (${missingModels.length}): ${missingModels.sort().join(", ")}`);
      if (brokenModels.length) report.push(`  nečitelné modely: ${brokenModels.map((n) => `${n} (${scan[`models/${n}`].error})`).join(", ")}`);
      if (missingTextures.length) report.push(`  chybí textury (${missingTextures.length}): ${missingTextures.sort().join(", ")}`);
    }
  }
  const nonBmp = new Set<string>();
  for (const info of Object.values(scan)) for (const t of info.textures) if (!t.startsWith("ck:") && !t.endsWith(".bmp")) nonBmp.add(t);
  if (nonBmp.size) report.push(`\nTextury v jiném formátu než BMP (zatím se nenačítají): ${[...nonBmp].sort().join(", ")}`);

  const models = [...sources.models.keys()].sort().map((n) => [n, statSync(join(out, "models", n)).size] as [string, number]);
  writeFileSync(
    join(out, "manifest.json"),
    JSON.stringify(
      {
        format: 1,
        created: new Date().toISOString(),
        gameDir,
        missions,
        models,
        textures: sources.maps.size,
        colorKeyedTextures: colorKeyed.size,
      },
      null,
      1,
    ),
  );
  writeFileSync(join(out, "report.txt"), (report.length ? report : ["Vše v pořádku – všem misím nic nechybí."]).join("\n") + "\n");
  console.log(`  ${Object.keys(missions).length} misí, ${problems} s chybějícími modely/texturami → ${join(out, "report.txt")}`);
  console.log(`Hotovo za ${secs()}. Spusť npm run dev – prohlížečka teď čte jen z ${out}.`);
}
