// Lists every file a mission needs (relative to extracted/) and reports missing ones.
//   node tools/mission-deps.ts <extractedDir> <mission>   e.g. node tools/mission-deps.ts ../extracted freeride
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseScene2, parseCacheBin } from "../src/formats/scene2.ts";
import { parse4DS } from "../src/formats/fourds.ts";
const root = process.argv[2], mission = process.argv[3];
const ab = (p: string) => { const b = readFileSync(join(root, p)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
const out = new Set<string>();
const base = `missions/${mission}`;
for (const f of ["scene.4ds", "scene2.bin", "cache.bin"]) out.add(`${base}/${f}`);
const s = parseScene2(ab(`${base}/scene2.bin`));
const models = new Set<string>([`${base}/scene.4ds`]);
for (const o of s.objects) if (o.type === 9 && o.model) models.add(`models/${o.model}`);
for (const c of parseCacheBin(ab(`${base}/cache.bin`))) for (const i of c.instances) models.add(`models/${i.model}`);
for (const m of models) {
  if (!existsSync(join(root, m))) { console.error("missing", m); continue; }
  out.add(m);
  try {
    const md = parse4DS(ab(m));
    for (const mt of md.materials) for (const t of [mt.diffuseTexture, mt.opacityTexture]) if (t) { const p = `maps/${t}`; if (existsSync(join(root, p))) out.add(p); else console.error("missing", p); }
  } catch (e) { console.error("fail", m, String(e)); }
}
console.log([...out].join("\n"));
