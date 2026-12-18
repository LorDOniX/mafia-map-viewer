// Precomputed lighting of the city/terrain (scene.4ds frames): the game's lightmaps from scene2.bin.
// Bitmap lightmaps of a whole mission are packed into a few atlas textures; every lightmapped part gets its own
// geometry (lightmap vertices can split 4DS vertices) with a second uv set, and unlit materials that multiply
// the diffuse texture with the lightmap – like the game, which does not light these surfaces dynamically.
import * as THREE from "three";
import { parseLightmap, type BitmapLightmapLod } from "../formats/lightmap.ts";
import { ObjectType, type Scene2 } from "../formats/scene2.ts";
import type { Lod } from "../formats/fourds.ts";
import { followAnimation, useKeyedEdges, type ModelPart, type ModelTemplate, type PartLod } from "./assets.ts";

const PAGE = 2048;
const STORAGE_KEY = "useLightmaps";
export const lightmapsEnabled = () => localStorage.getItem(STORAGE_KEY) !== "0";
export const setLightmapsEnabled = (on: boolean) => localStorage.setItem(STORAGE_KEY, on ? "1" : "0");
const PAD = 1;
/**
 * The game modulates 2× in gamma space (texture × lightmap × 2, lightmap 0.5 = unchanged texture).
 * three multiplies linear colours, so the gain is 2^2.2 there (lin(a·b·2) ≈ lin(a)·lin(b)·2^2.2).
 */
export const LIGHTMAP_SCALE = Math.pow(2, 2.2);

const srgbToLinear = (c: number) => (c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4));

interface Placed {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** shelf packer over fixed-size pages */
class Atlas {
  pages: Uint8Array[] = [];
  /** rows used per page (the last page is usually far from full → its texture is cropped) */
  heights: number[] = [];
  private shelf = { page: -1, x: 0, y: 0, h: 0 };

  place(w: number, h: number): Placed {
    const W = w + 2 * PAD;
    const H = h + 2 * PAD;
    const s = this.shelf;
    if (s.page < 0 || s.x + W > PAGE) {
      s.y += s.h;
      s.x = 0;
      s.h = 0;
    }
    if (s.page < 0 || s.y + H > PAGE) {
      this.pages.push(new Uint8Array(PAGE * PAGE * 4));
      this.heights.push(0);
      s.page = this.pages.length - 1;
      s.x = s.y = s.h = 0;
    }
    const p = { page: s.page, x: s.x + PAD, y: s.y + PAD, w, h };
    s.x += W;
    s.h = Math.max(s.h, H);
    this.heights[s.page] = Math.max(this.heights[s.page], s.y + H);
    return p;
  }

  /** copy RGB pixels with a replicated 1 px border */
  write(p: Placed, rgb: Uint8Array) {
    const page = this.pages[p.page];
    for (let y = -PAD; y < p.h + PAD; y++) {
      const sy = Math.min(Math.max(y, 0), p.h - 1);
      for (let x = -PAD; x < p.w + PAD; x++) {
        const sx = Math.min(Math.max(x, 0), p.w - 1);
        const si = (sy * p.w + sx) * 3;
        const di = ((p.y + y) * PAGE + p.x + x) * 4;
        page[di] = rgb[si];
        page[di + 1] = rgb[si + 1];
        page[di + 2] = rgb[si + 2];
        page[di + 3] = 255;
      }
    }
  }
}

const basicCache = new Map<string, THREE.MeshBasicMaterial>();
function unlitCopy(src: THREE.Material, lightMap: THREE.Texture | null, vertexColors: boolean): THREE.Material {
  const key = `${src.uuid}|${lightMap?.uuid ?? ""}|${vertexColors}`;
  let m = basicCache.get(key);
  if (m) return m;
  const l = src as THREE.MeshLambertMaterial;
  if (!l.isMeshLambertMaterial) return src;
  if (l.blending === THREE.AdditiveBlending) return src; // glows stay as they are
  m = new THREE.MeshBasicMaterial({
    map: l.map,
    alphaMap: l.alphaMap,
    color: l.color.clone().multiplyScalar(vertexColors ? LIGHTMAP_SCALE : 1),
    transparent: l.transparent,
    opacity: l.opacity,
    alphaTest: l.alphaTest,
    side: l.side,
    depthWrite: l.depthWrite,
    envMap: l.envMap,
    reflectivity: l.reflectivity,
    combine: l.combine,
    lightMap,
    // MeshBasicMaterial divides the lightmap by π (physically based light units) → undo it
    lightMapIntensity: LIGHTMAP_SCALE * Math.PI,
    vertexColors,
  });
  m.name = `${l.name} (lightmap)`;
  m.userData = { ...l.userData, lightmapped: true };
  if (l.userData.keyedEdges) useKeyedEdges(m);
  followAnimation(l, m);
  basicCache.set(key, m);
  return m;
}

function bitmapLodGeometry(lod: Lod, lm: BitmapLightmapLod, placed: Placed[], pageHeights: number[]): THREE.BufferGeometry {
  const n = lm.sourceVertex.length;
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const uv = new Float32Array(n * 2);
  const uv1 = new Float32Array(n * 2);
  const v = lod.vertices;
  for (let i = 0; i < n; i++) {
    const s = lm.sourceVertex[i] * 8;
    pos.set([v[s], v[s + 1], v[s + 2]], i * 3);
    nor.set([v[s + 3], v[s + 4], v[s + 5]], i * 3);
    uv.set([v[s + 6], v[s + 7]], i * 2);
    const p = placed[lm.bitmap[i]];
    const u = THREE.MathUtils.clamp(lm.uv[i * 2], 0, 1);
    const w = THREE.MathUtils.clamp(lm.uv[i * 2 + 1], 0, 1);
    uv1[i * 2] = (p.x + u * p.w) / PAGE;
    uv1[i * 2 + 1] = (p.y + w * p.h) / pageHeights[p.page];
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(nor, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  g.setAttribute("uv1", new THREE.BufferAttribute(uv1, 2));
  g.setIndex(new THREE.BufferAttribute(lm.indices, 1));
  return g;
}

type LodBuilder = (pages: THREE.Texture[]) => PartLod[];

/**
 * Parse one lightmap of `part` and reserve its bitmaps in the atlas; the returned builder creates the lightmapped
 * LODs once the atlas pages exist (null = no usable lightmap). `part.lods` are left untouched.
 */
function prepareLightmap(tpl: ModelTemplate, part: ModelPart, data: Uint8Array, name: string, atlas: Atlas): LodBuilder | null {
  if (part.billboardAxis !== undefined) return null;
  const frame = part.frame;
  const source = frame.instanceId ? tpl.raw.frames[frame.instanceId - 1] : frame;
  if (!source?.lods?.length) return null;
  let lm;
  try {
    lm = parseLightmap(data);
  } catch (e) {
    console.warn(`lightmap ${name}:`, e);
    return null;
  }
  if (!lm) return null;
  const srcLods = source.lods;
  const lods = part.baseLods ?? part.lods;
  const materialsOf = (lod: Lod) => lod.faceGroups.map((fg) => (fg.materialId > 0 ? tpl.materials[fg.materialId - 1] : undefined));

  if (lm.type === "vertex") {
    const lmLods = lm.lods;
    return () =>
      lods.map((old) => {
        const c = lmLods[old.source]?.colors;
        const lod = srcLods[old.source];
        if (!c || !lod || c.length !== lod.vertexCount * 4) return old;
        const col = new Float32Array(lod.vertexCount * 3);
        for (let k = 0; k < lod.vertexCount; k++) {
          // sRGB-ish bytes → linear, like texture colours
          col[k * 3] = srgbToLinear(c[k * 4] / 255);
          col[k * 3 + 1] = srgbToLinear(c[k * 4 + 1] / 255);
          col[k * 3 + 2] = srgbToLinear(c[k * 4 + 2] / 255);
        }
        return { ...old, geometry: withColors(old.geometry, col), materials: old.materials.map((m) => unlitCopy(m, null, true)) };
      });
  }

  // bitmap lightmaps: place every bitmap into the atlas now, build geometry once the pages exist
  // all bitmaps of one LOD must share an atlas page (one material per page): if the page fills up
  // in the middle, place the whole LOD again on the fresh page
  const placedPerLod = lm.lods.map((l) => {
    let placed = l.bitmaps.map((b) => atlas.place(b.width, b.height));
    if (placed.some((p) => p.page !== placed[0].page)) placed = l.bitmaps.map((b) => atlas.place(b.width, b.height));
    placed.forEach((p, k) => atlas.write(p, l.bitmaps[k].pixels));
    return placed;
  });
  const lmLods = lm.lods;
  return (pages) =>
    lods.map((old) => {
      const i = old.source;
      const l = lmLods[i];
      const lod = srcLods[i];
      if (!l || !lod || l.faceGroupFaces.length !== lod.faceGroups.length) return old;
      const g = bitmapLodGeometry(lod, l, placedPerLod[i], pages.map((t) => (t as THREE.DataTexture).image.height));
      // groups: only face groups that have a material (same rule as the normal geometry)
      const mats = materialsOf(lod);
      const used: THREE.Material[] = [];
      let start = 0;
      // all bitmaps of one part live on one page unless the part is huge; use the page of its first bitmap
      const page = pages[placedPerLod[i][0]?.page ?? 0];
      l.faceGroupFaces.forEach((faces, k) => {
        const m = mats[k];
        if (m && faces > 0) {
          g.addGroup(start, faces * 3, used.length);
          used.push(unlitCopy(m, page, false));
        }
        start += faces * 3;
      });
      g.computeBoundingSphere();
      g.computeBoundingBox();
      return { ...old, geometry: g, materials: used };
    });
}

function atlasTextures(atlas: Atlas): THREE.Texture[] {
  return atlas.pages.map((data, i) => {
    const h = Math.min(PAGE, Math.max(4, Math.ceil(atlas.heights[i] / 4) * 4));
    // slice (not subarray): the full 16 MB page can be garbage collected
    const t = new THREE.DataTexture(h < PAGE ? data.slice(0, PAGE * h * 4) : data, PAGE, h, THREE.RGBAFormat);
    t.colorSpace = THREE.SRGBColorSpace;
    t.channel = 1;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearFilter;
    t.generateMipmaps = false;
    t.needsUpdate = true;
    return t;
  });
}

/**
 * Replace the LODs of lightmapped scene.4ds parts with lightmapped versions (in place, once per template).
 * Returns the number of lightmapped parts.
 */
export function applyLightmaps(tpl: ModelTemplate, scene2: Scene2): number {
  if (tpl.userData?.lightmapped !== undefined) return tpl.userData.lightmapped as number;
  const byName = new Map(tpl.parts.map((p) => [p.name, p]));
  const atlas = new Atlas();
  const jobs: { part: ModelPart; build: LodBuilder }[] = [];
  for (const o of scene2.objects) {
    if (!o.lightmap) continue;
    const part = byName.get(o.name);
    const build = part && prepareLightmap(tpl, part, o.lightmap, o.name, atlas);
    if (part && build) jobs.push({ part, build });
  }
  const pages = atlasTextures(atlas);
  for (const j of jobs) {
    j.part.baseLods ??= j.part.lods;
    j.part.lods = j.build(pages);
  }
  tpl.userData = { ...(tpl.userData ?? {}), lightmapped: jobs.length };
  return jobs.length;
}

/**
 * scene2 lightmaps named "<object>.<frame>": one frame of one placed model (every placement is lit differently).
 * Returns per placement → frame name → lightmap data.
 */
export function placementLightmaps(scene2: Scene2): Map<string, Map<string, Uint8Array>> {
  const models = new Set(scene2.objects.filter((o) => o.type === ObjectType.Model && o.model).map((o) => o.name));
  const out = new Map<string, Map<string, Uint8Array>>();
  for (const o of scene2.objects) {
    if (!o.lightmap) continue;
    // object names may contain dots themselves → try every split
    for (let dot = o.name.indexOf("."); dot > 0; dot = o.name.indexOf(".", dot + 1)) {
      const obj = o.name.slice(0, dot);
      if (!models.has(obj)) continue;
      let frames = out.get(obj);
      if (!frames) out.set(obj, (frames = new Map()));
      frames.set(o.name.slice(dot + 1), o.lightmap);
      break;
    }
  }
  return out;
}

/** lightmapped LODs for single placements of model parts (shared atlas); null where the lightmap does not fit */
export function buildPartLightmaps(items: { tpl: ModelTemplate; part: ModelPart; data: Uint8Array; name: string }[]): (PartLod[] | null)[] {
  const atlas = new Atlas();
  const builders = items.map((it) => prepareLightmap(it.tpl, it.part, it.data, it.name, atlas));
  const pages = atlasTextures(atlas);
  return builders.map((b) => (b ? b(pages) : null));
}

/** average light (gamma RGB 0..1) of the LOD 0 texels / vertices of some lightmaps; null when none is readable */
export function averageLight(list: Uint8Array[]): [number, number, number] | null {
  const sum = [0, 0, 0];
  let n = 0;
  for (const data of list) {
    let lm;
    try {
      lm = parseLightmap(data);
    } catch {
      continue;
    }
    const l = lm?.lods[0];
    if (!lm || !l) continue;
    if (lm.type === "vertex") {
      const c = (l as { colors: Uint8Array }).colors;
      for (let i = 0; i < c.length; i += 4, n++) for (let k = 0; k < 3; k++) sum[k] += c[i + k];
    } else
      for (const b of (l as BitmapLightmapLod).bitmaps)
        for (let i = 0; i < b.pixels.length; i += 3, n++) for (let k = 0; k < 3; k++) sum[k] += b.pixels[i + k];
  }
  return n ? [sum[0] / n / 255, sum[1] / n / 255, sum[2] / n / 255] : null;
}

/**
 * LODs lit by one constant colour: models whose frames do not match their lightmaps (replaced by a mod) get at least
 * the average light the original object had there, instead of the dark dynamic lighting of interiors.
 */
export function flatLitLods(part: ModelPart, light: [number, number, number]): PartLod[] | null {
  if (part.billboardAxis !== undefined) return null;
  const lin = light.map(srgbToLinear);
  return (part.baseLods ?? part.lods).map((old) => {
    const n = old.geometry.getAttribute("position").count;
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) col.set(lin, i * 3);
    return { ...old, geometry: withColors(old.geometry, col), materials: old.materials.map((m) => unlitCopy(m, null, true)) };
  });
}

/** geometry sharing the attributes of `g` (no copies), plus vertex colours */
function withColors(g: THREE.BufferGeometry, colors: Float32Array): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  for (const [name, a] of Object.entries(g.attributes)) out.setAttribute(name, a);
  out.setIndex(g.index);
  for (const gr of g.groups) out.addGroup(gr.start, gr.count, gr.materialIndex);
  out.boundingSphere = g.boundingSphere?.clone() ?? null;
  out.boundingBox = g.boundingBox?.clone() ?? null;
  out.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return out;
}

/** back to dynamically lit LODs */
export function removeLightmaps(tpl: ModelTemplate) {
  if (tpl.userData?.lightmapped === undefined) return;
  for (const p of tpl.parts) if (p.baseLods) p.lods = p.baseLods;
  delete tpl.userData.lightmapped;
}
