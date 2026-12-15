// Extracts everything the map viewer needs from the game's DTA archives.
//   npm run extract                 (game folder = parent of this project)
//   MAFIA_DIR="D:\Games\Mafia" npm run extract
// Output goes to <game folder>/extracted (override with MAFIA_EXTRACTED). Re-running skips existing files.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { extractArchive } from "./dta.ts";

const gameDir = resolve(process.env.MAFIA_DIR ?? "..");
const outDir = resolve(process.env.MAFIA_EXTRACTED ?? join(gameDir, "extracted"));

function findArchive(name: string): string | null {
  for (const dir of [gameDir, join(gameDir, "data")]) {
    for (const n of [name, name.toLowerCase(), name.toUpperCase().replace(".DTA", ".dta")]) {
      const p = join(dir, n);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

const plan: [string, string][] = [
  ["A1.dta", "missions"],
  ["A2.dta", "models"],
  ["A4.dta", "character animations (anims)"],
  ["A6.dta", "textures (maps)"],
];
for (const [file, what] of plan) {
  const p = findArchive(file);
  if (!p) {
    console.warn(`! ${file} (${what}) not found in ${gameDir} or ${join(gameDir, "data")}`);
    continue;
  }
  console.log(`> ${file} – ${what}`);
  extractArchive(p, outDir);
}
// a8.dta = official patch data, must override the base files
const patch = findArchive("a8.dta");
if (patch) {
  console.log("> a8.dta – patch (overwrites)");
  extractArchive(patch, outDir, undefined, true);
}
console.log(`Done. Data in ${outDir}`);
