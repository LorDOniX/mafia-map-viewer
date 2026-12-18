// Prepares everything the viewer loads into one folder – run once after installing, again after
// changing game files or mods:
//
//   npm run data                         (game folder = parent of this project)
//   npm run data -- --seconds 150        (stop after ~150 s; the next run continues)
//   MAFIA_DIR="D:\Games\Mafia" npm run data
//
// Steps (each one skips work that is already done):
//   1. extract the DTA archives (A1 missions, A2 models, A4 + AC + A3 animations, A6 textures, a8 patch on top,
//      AB music, A7/A5 cut-scenes, and all of A0 (sounds + 6 169 dialogue lines), AA (tables, lip-sync), A9)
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
//                                 /scene.5ds       animated scene frames (9 missions)
//                                 /check.bin       AI paths (walkers, cars)
//                                 /road.bin        crossroads
//                                 /tree.klz        collisions
//                                 /effects.bin     placed particle effects (smoke, fire, fountains)
//                                 /rmorf.bin       morph frames animated in the mission (laundry…), not used yet
//                                 /car_table.dat   copy of tables/vehicles.dat per mission, not used
//                                 /clusters.seg    AI segments ("AISEG-V1.1"), not used
//   viewer-data/models/<name>.4ds / .5ds / .6ds    all models (+ the looping animation of 33 of them, shadow volumes)
//   viewer-data/anims/<name>.5ds / .tck            character animations (A4, AC, A3) + their root-motion tracks
//   viewer-data/sounds/<name>.wav                  all sounds of A0: ambience, cars, dialogue NNNNNNNN.wav
//   viewer-data/sounds/music/<name>.ogg            music (AB)
//   viewer-data/tables/*                           all of AA: vehicles, subtitles textdb_cz/en/de, load.def (loading
//                                                  screens), effects.txt/.tbl, sounds/voices/materials tables, fonts…
//   viewer-data/tables/dat/NNNNNNNN.dat            lip-sync of the dialogue lines
//   viewer-data/records/*.rep, diff/*.chg          cut-scenes (A7, A5)
//   viewer-data/maps/<name>.bmp / .tga             original textures (fallback, previews, glTF export)
//   viewer-data/maps/<name>.btx / .ck.btx          GPU-ready textures
//   viewer-data/maps/colorkeys.json                exact key colours of texture-pack textures (from the 8-bit originals)
//
// The game data stays copyrighted – keep viewer-data local, never publish it.
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { extractArchive } from "./dta.ts";
import { decodeBMP, keyFromOriginal } from "../src/formats/bmp.ts";
import { encodeBtx } from "../src/formats/btx.ts";
import { parse4DS, MtlFlag } from "../src/formats/fourds.ts";
import { parseScene2, parseCacheBin, ObjectType } from "../src/formats/scene2.ts";
import { parseDoorData } from "../src/world/doors.ts";
import { parseVehicles, vehicleSoundFiles } from "../src/formats/vehicles.ts";
import { parseChg, parseRep, chgSoundFiles } from "../src/formats/cutscene.ts";

const gameDir = resolve(process.env.MAFIA_DIR ?? "..");
const extracted = resolve(process.env.MAFIA_EXTRACTED ?? join(gameDir, "extracted"));
const out = resolve(process.env.MAFIA_DATA ?? join(gameDir, "viewer-data"));
const oldBaked = join(gameDir, "baked"); // output of the earlier `npm run bake`, reused if present
const secIdx = process.argv.indexOf("--seconds");
const deadline = secIdx > 0 ? Date.now() + Number(process.argv[secIdx + 1]) * 1000 : Infinity;
const t0 = Date.now();
const MISSION_FILES = ["scene2.bin", "cache.bin", "scene.4ds", "scene.5ds", "check.bin", "road.bin", "tree.klz", "effects.bin", "car_table.dat", "rmorf.bin", "clusters.seg"];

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
// animations were added later → own marker, so older extractions only need A4
const animsMarker = join(extracted, ".anims-done");
if (!stopped && !existsSync(animsMarker) && !timeUp()) {
  const a4 = findArchive("a4.dta");
  if (a4) {
    console.log("  rozbaluji animace postav (A4)…");
    extractArchive(a4, extracted, "anims/");
    writeFileSync(animsMarker, new Date().toISOString());
  } else console.warn(`  ! a4.dta (animace) nenalezen – postavy zůstanou v T-póze`);
}
// AC.dta = further 744 animations (cut-scene breathing, interiors…); A4 keeps priority for the 77 shared names
const animsAcMarker = join(extracted, ".anims-ac-done");
if (!stopped && !existsSync(animsAcMarker) && !timeUp()) {
  const ac = findArchive("ac.dta");
  if (ac) {
    console.log("  rozbaluji další animace (AC)…");
    extractArchive(ac, extracted, "anims/");
    writeFileSync(animsAcMarker, new Date().toISOString());
  }
}
// A3.dta = 169 cut-scene animations (record*.rep: "!M3_B_TommyPrichod", "13btomi 001", "15g_loko01"…)
const animsA3Marker = join(extracted, ".anims-a3-done");
if (!stopped && !existsSync(animsA3Marker) && !timeUp()) {
  const a3 = findArchive("a3.dta");
  if (a3) {
    console.log("  rozbaluji animace cut-scén (A3)…");
    extractArchive(a3, extracted, "anims/");
    writeFileSync(animsA3Marker, new Date().toISOString());
  }
}

// ambient sounds (A0, ~1 GB in total) → only the ones the missions place in the world
const soundsMarker = join(extracted, ".sounds-v2-done"); // v2: + door sounds
if (!stopped && !existsSync(soundsMarker) && !timeUp()) {
  const a0 = findArchive("a0.dta");
  if (a0) {
    const wanted = new Set<string>();
    for (const root of [gameDir, extracted]) {
      const mdir = list(root).find((d) => d.toLowerCase() === "missions");
      if (!mdir) continue;
      for (const m of list(join(root, mdir))) {
        const f = list(join(root, mdir, m)).find((n) => n.toLowerCase() === "scene2.bin");
        if (!f) continue;
        try {
          for (const o of parseScene2(ab(readFileSync(join(root, mdir, m, f)))).objects) {
            if (o.sound?.file) wanted.add(`sounds/${o.sound.file}`);
            if (o.specialType === 6 && o.specialData) for (const snd of parseDoorData(o.specialData).sounds) if (snd) wanted.add(`sounds/${snd.toLowerCase()}`);
          }
        } catch {
          /* reported later */
        }
      }
    }
    console.log(`  rozbaluji ${wanted.size} zvuků prostředí (A0)…`);
    extractArchive(a0, extracted, (n) => wanted.has(n));
    writeFileSync(soundsMarker, new Date().toISOString());
  } else console.warn(`  ! a0.dta (zvuky) nenalezen – mapa zůstane bez zvuků`);
}

// music (AB.dta, 37 ogg ≈ 120 MB): district music + mission tracks
const musicMarker = join(extracted, ".music-done");
if (!stopped && !existsSync(musicMarker) && !timeUp()) {
  const abDta = findArchive("ab.dta");
  if (abDta) {
    console.log("  rozbaluji hudbu (AB)…");
    extractArchive(abDta, extracted, (n) => n.startsWith("sounds/music/") && n.endsWith(".ogg"));
    writeFileSync(musicMarker, new Date().toISOString());
  } else console.warn(`  ! ab.dta (hudba) nenalezen – mapa zůstane bez hudby`);
}

// drivable cars: tables/vehicles.bin + carindex.def (AA) and the engine / crash sounds they name (A0, ~30 MB)
const carsMarker = join(extracted, ".cars-done");
if (!stopped && !existsSync(carsMarker) && !timeUp()) {
  const aa = findArchive("aa.dta");
  const a0 = findArchive("a0.dta");
  if (aa && a0) {
    console.log("  rozbaluji tabulky aut (AA) a zvuky motorů (A0)…");
    extractArchive(aa, extracted, (n) => n === "tables/vehicles.bin" || n === "tables/carindex.def", true);
    try {
      const defs = parseVehicles(ab(readFileSync(join(extracted, "tables", "vehicles.bin"))));
      const wanted = new Set([...vehicleSoundFiles(defs)].map((f) => `sounds/${f}`));
      extractArchive(a0, extracted, (n) => wanted.has(n));
      writeFileSync(carsMarker, new Date().toISOString());
    } catch (e) {
      console.warn(`  ! tables/vehicles.bin nejde přečíst (${(e as Error).message}) – auta pojedou bez zvuku`);
    }
  } else console.warn(`  ! aa.dta / a0.dta nenalezen – auta pojedou bez zvuku motoru`);
}

// tram sounds (rolling loop, bell, brakes) – used by the engine itself, no table names them
const tramMarker = join(extracted, ".tram-sounds-done");
if (!stopped && !existsSync(tramMarker) && !timeUp()) {
  const a0 = findArchive("a0.dta");
  if (a0) {
    extractArchive(a0, extracted, (n) => /^sounds\/tram[0-9.]+\.wav$/.test(n));
    writeFileSync(tramMarker, new Date().toISOString());
  }
}
// plane engine + UFO hum (movers.ts)
const planeMarker = join(extracted, ".plane-sounds-done");
if (!stopped && !existsSync(planeMarker) && !timeUp()) {
  const a0 = findArchive("a0.dta");
  if (a0) {
    extractArchive(a0, extracted, (n) => n === "sounds/16b_letadlo.wav" || n === "sounds/ufo_1.wav");
    writeFileSync(planeMarker, new Date().toISOString());
  }
}

// cut-scenes: records/*.rep (A7), diff/*.chg (A5), subtitles tables/textdb_cz.def (AA) + their sounds (A0)
const cutMarker = join(extracted, ".cutscenes-done");
if (!stopped && !existsSync(cutMarker) && !timeUp()) {
  const a7 = findArchive("a7.dta");
  const a5 = findArchive("a5.dta");
  const aa = findArchive("aa.dta");
  const a0 = findArchive("a0.dta");
  if (a7 && a5 && a0) {
    console.log("  rozbaluji cutscény (A7 záznamy, A5 změny scény, titulky z AA) a jejich zvuky (A0)…");
    extractArchive(a7, extracted, "records/");
    extractArchive(a5, extracted, "diff/");
    if (aa) extractArchive(aa, extracted, (n) => n === "tables/textdb_cz.def", true);
    const wanted = new Set<string>();
    for (const f of list(join(extracted, "diff")))
      try {
        for (const w of chgSoundFiles(parseChg(ab(readFileSync(join(extracted, "diff", f)))))) wanted.add(`sounds/${w}`);
      } catch {
        /* broken file – the viewer reports it */
      }
    for (const f of list(join(extracted, "records")))
      try {
        for (const e of parseRep(ab(readFileSync(join(extracted, "records", f)))).sounds)
          if (/^fmv /i.test(e.name)) wanted.add(`sounds/${e.name.slice(4).toLowerCase()}.wav`);
      } catch {
        /* see above */
      }
    extractArchive(a0, extracted, (n) => wanted.has(n));
    writeFileSync(cutMarker, new Date().toISOString());
  } else console.warn(`  ! a7.dta / a5.dta nenalezen – cutscény nepůjdou přehrát`);
}

// everything else worth having: the whole A0 (dialogue 00010100.wav…, footsteps, hits – ~1 GB), all tables of AA
// (lip-sync tables/dat/*.dat, sound / voice / effect tables, other languages, fonts) and A9 (system leftovers)
const fullMarker = join(extracted, ".full-data-done");
if (!stopped && !existsSync(fullMarker) && !timeUp()) {
  console.log("  rozbaluji zbytek dat: dabing a zvuky (A0, ~1 GB), tabulky (AA), A9…");
  let ok = true;
  for (const file of ["aa.dta", "a9.dta", "a0.dta"]) {
    const p = findArchive(file);
    if (p) extractArchive(p, extracted);
    else if (file !== "a9.dta") ok = false;
    if (timeUp()) {
      ok = false;
      break;
    }
  }
  if (ok) writeFileSync(fullMarker, new Date().toISOString());
  else if (timeUp()) stop("rozbalování dabingu");
}

// ---------- 2. merge loose + extracted into viewer-data ----------
const roots = [gameDir, extracted]; // first hit wins
const sources = {
  missions: new Map<string, Map<string, string>>(),
  models: new Map<string, string>(),
  maps: new Map<string, string>(),
  anims: new Map<string, string>(),
  sounds: new Map<string, string>(),
  music: new Map<string, string>(),
};
const EXT = { models: [".4ds", ".5ds", ".6ds"], maps: [".bmp", ".tga"], anims: [".5ds", ".tck"], sounds: [".wav"] } as const;
for (const root of roots) {
  for (const dir of list(root)) {
    const d = dir.toLowerCase();
    if (d === "models" || d === "maps" || d === "anims" || d === "sounds") {
      const target = sources[d];
      const exts: readonly string[] = EXT[d];
      for (const n of list(join(root, dir))) {
        const l = n.toLowerCase();
        if (exts.some((e) => l.endsWith(e)) && !target.has(l)) target.set(l, join(root, dir, n));
        else if (d === "sounds" && l === "music") {
          for (const t of list(join(root, dir, n))) {
            const tl = t.toLowerCase();
            if (tl.endsWith(".ogg") && !sources.music.has(tl)) sources.music.set(tl, join(root, dir, n, t));
          }
        }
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
// a loose model in the game folder wins over the archive – unless it is broken (e.g. a modded 9dixie2.4DS
// in a newer format): then the original from A2.dta is used
{
  const loose = list(gameDir).find((d) => d.toLowerCase() === "models");
  const packed = list(extracted).find((d) => d.toLowerCase() === "models");
  if (loose && packed) {
    const orig = new Map(list(join(extracted, packed)).map((n) => [n.toLowerCase(), join(extracted, packed, n)]));
    for (const [n, src] of sources.models) {
      const alt = orig.get(n);
      if (!alt || !src.startsWith(join(gameDir, loose))) continue;
      try {
        parse4DS(ab(readFileSync(src)));
      } catch (e) {
        try {
          parse4DS(ab(readFileSync(alt)));
          sources.models.set(n, alt);
          console.warn(`  ! ${loose}/${n} ve složce hry je nečitelný (${(e as Error).message.slice(0, 60)}) – použit originál z A2.dta`);
        } catch {
          /* both broken → keep the loose one, the report lists it */
        }
      }
    }
  }
}

let linked = 0;
let copied = 0;
function place(src: string, dst: string) {
  const s = statSync(src);
  if (existsSync(dst)) {
    const d = statSync(dst);
    if (d.ino === s.ino && d.ino !== 0) return; // already the same file (hard link)
    if (d.size === s.size && d.mtimeMs >= s.mtimeMs) return; // up to date copy
    if (d.nlink > 1) {
      // hard link to some other source file: writing into it would change that file too → replace the link
      try {
        unlinkSync(dst);
      } catch {
        console.warn(`  ! ${dst} nejde nahradit (hard link), přeskočeno`);
        return;
      }
    } else {
      copyFileSync(src, dst); // overwrite in place (no delete needed)
      copied++;
      return;
    }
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
  console.log(`2/4 slučuji do ${out}: ${sources.missions.size} misí, ${sources.models.size} modelů, ${sources.maps.size} textur, ${sources.anims.size} animací, ${sources.sounds.size} zvuků, ${sources.music.size} skladeb…`);
  outer: for (const [m, files] of sources.missions) {
    mkdirSync(join(out, "missions", m), { recursive: true });
    for (const [n, src] of files) place(src, join(out, "missions", m, n));
    if (timeUp()) break outer;
  }
  for (const kind of ["models", "maps", "anims", "sounds", "music"] as const) {
    if (timeUp()) break;
    const dirOut = kind === "music" ? join(out, "sounds", "music") : join(out, kind);
    mkdirSync(dirOut, { recursive: true });
    let i = 0;
    for (const [n, src] of sources[kind]) {
      place(src, join(dirOut, n));
      if (++i % 500 === 0) process.stdout.write(`\r  ${kind}: ${i}/${sources[kind].size}`);
      if (timeUp()) break;
    }
    process.stdout.write("\n");
  }
  // all tables (vehicles, subtitles, sound / voice / effect tables, fonts) + tables/dat/*.dat (lip-sync)
  const tables = new Map<string, string>();
  for (const root of roots) {
    const tdir = list(root).find((d) => d.toLowerCase() === "tables");
    if (!tdir) continue;
    for (const n of list(join(root, tdir))) {
      const l = n.toLowerCase();
      const p = join(root, tdir, n);
      if (l === "dat") {
        for (const d of list(p)) if (!tables.has(`dat/${d.toLowerCase()}`)) tables.set(`dat/${d.toLowerCase()}`, join(p, d));
      } else if (/\.[a-z0-9]+$/.test(l) && !tables.has(l) && statSync(p).isFile()) tables.set(l, p);
    }
  }
  if ([...tables.keys()].some((k) => k.startsWith("dat/"))) mkdirSync(join(out, "tables", "dat"), { recursive: true });
  if (tables.size) mkdirSync(join(out, "tables"), { recursive: true });
  for (const [l, src] of tables) place(src, join(out, "tables", l));
  // cut-scene recordings + scene changes
  for (const [dir, ext] of [["records", ".rep"], ["diff", ".chg"]]) {
    const files = new Map<string, string>();
    for (const root of roots) {
      const d = list(root).find((x) => x.toLowerCase() === dir);
      for (const n of d ? list(join(root, d)) : []) if (n.toLowerCase().endsWith(ext) && !files.has(n.toLowerCase())) files.set(n.toLowerCase(), join(root, d!, n));
    }
    if (files.size) mkdirSync(join(out, dir), { recursive: true });
    for (const [l, src] of files) place(src, join(out, dir, l));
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
  // bump when colour keying in decodeBMP changes → all .ck.btx are baked again
  const CK_VERSION = "3";
  const ckMarker = join(out, "maps", ".ck-version");
  const ckCurrent = existsSync(ckMarker) && readFileSync(ckMarker, "utf8").trim() === CK_VERSION;
  // texture packs replace the game's 8-bit textures (key = palette entry 0) by true-colour ones: the exact key
  // colour is the colour of the new image under the original's transparent pixels (browser reads colorkeys.json)
  const colorKeys: Record<string, number> = {};
  const originals = new Map(list(join(extracted, "maps")).map((n) => [n.toLowerCase(), join(extracted, "maps", n)]));
  for (const name of colorKeyed) {
    const src = sources.maps.get(name);
    const orig = originals.get(name);
    if (!src || !orig || src === orig || !name.endsWith(".bmp")) continue;
    try {
      const hd = readFileSync(src);
      const og = readFileSync(orig);
      if (hd.readUInt16LE(28) <= 8 || og.readUInt16LE(28) > 8) continue;
      const k = keyFromOriginal(decodeBMP(ab(hd)), decodeBMP(ab(og), true));
      if (k !== null) colorKeys[name] = k;
    } catch {
      /* unreadable → the browser guesses */
    }
  }
  writeFileSync(join(out, "maps", "colorkeys.json"), JSON.stringify(colorKeys));
  for (const [name, src] of sources.maps) {
    if (timeUp()) {
      stop("pečení textur");
      break;
    }
    done++;
    if (!name.endsWith(".bmp")) continue; // TGAs (few, with alpha) are decoded in the browser
    const srcTime = statSync(src).mtimeMs;
    for (const ck of colorKeyed.has(name) ? [false, true] : [false]) {
      const file = `${name}${ck ? ".ck" : ""}.btx`;
      const dst = join(out, "maps", file);
      if ((ckCurrent || !ck) && existsSync(dst) && statSync(dst).mtimeMs >= srcTime) continue;
      const prev = join(oldBaked, "maps", file);
      if (!ck && existsSync(prev) && statSync(prev).mtimeMs >= srcTime) {
        place(prev, dst);
        reused++;
        continue;
      }
      let data: Uint8Array | null = null;
      try {
        const img = decodeBMP(ab(readFileSync(src)), ck, ck ? colorKeys[name] : undefined);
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
  if (!stopped) writeFileSync(ckMarker, CK_VERSION);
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
  // referenced by bazen.4ds but not shipped with the game either (the game shows the material colour)
  const ABSENT_IN_GAME = new Set(["water_079_c_0000.bmp"]);
  const hasMap = (t: string) => sources.maps.has(t) || ABSENT_IN_GAME.has(t) || !/\.(bmp|tga)$/.test(t);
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
  for (const info of Object.values(scan)) for (const t of info.textures) if (!t.startsWith("ck:") && !/\.(bmp|tga)$/.test(t)) nonBmp.add(t);
  if (nonBmp.size) report.push(`\nTextury v nepodporovaném formátu: ${[...nonBmp].sort().join(", ")}`);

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
