import * as THREE from "three";
import { decodeBMP } from "../formats/bmp.ts";
import { decodeTGA } from "../formats/tga.ts";
import { parseBtx } from "../formats/btx.ts";
import { perf } from "./perf.ts";
import { parse5DS, type Anim5DS } from "../formats/fiveds.ts";
import { poseVertices, skinAttributes } from "./skin.ts";
import { parse4DS, MtlFlag, FrameType, VisualType, type Model4DS, type Material4DS, type Frame4DS, type Lod } from "../formats/fourds.ts";

// ---------------- File loading ----------------
// The browser opens only ~6 connections per host, so thousands of small requests queue up.
// Requests made within a few milliseconds are therefore bundled into one POST /game-api/bundle
// (the dev server returns all files concatenated).
const BUNDLE_MAX = 300;
const BUNDLE_PARALLEL = 4;
let pending: { path: string; resolve: (b: ArrayBuffer | null) => void }[] = [];
let flushTimer = 0;
let activeBundles = 0;
const waiting: (() => void)[] = [];

function normalizePath(path: string) {
  return path.toLowerCase().replace(/\\/g, "/");
}

/**
 * "originální data hry" (opt-in, localStorage vanillaData = 1): models, textures and missions straight from the
 * DTA archives (virtual "orig/…", the dev server falls back to the normal file) – compare with the unmodded game
 */
export const vanillaData = typeof localStorage !== "undefined" && localStorage.getItem("vanillaData") === "1";
const VANILLA_DIRS = /^(maps|models|missions)\//;
function routePath(path: string) {
  const p = normalizePath(path);
  return vanillaData && VANILLA_DIRS.test(p) ? `orig/${p}` : p;
}

async function sendBundle(list: typeof pending) {
  if (activeBundles >= BUNDLE_PARALLEL) await new Promise<void>((r) => waiting.push(r));
  activeBundles++;
  const t = performance.now();
  try {
    const res = await fetch("/game-api/bundle", { method: "POST", body: JSON.stringify(list.map((e) => e.path)) });
    if (!res.ok) throw new Error(`bundle HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    perf.add("fetch (dávky)", performance.now() - t, buf.byteLength);
    const dv = new DataView(buf);
    const n = dv.getUint32(0, true);
    let off = 4 + 4 * n;
    for (let i = 0; i < n; i++) {
      const size = dv.getUint32(4 + 4 * i, true);
      if (size === 0xffffffff) list[i].resolve(null);
      else {
        list[i].resolve(buf.slice(off, off + size));
        off += size;
      }
    }
  } catch (e) {
    console.warn("bundle failed, falling back to single requests", e);
    for (const e2 of list) e2.resolve(await fetchSingle(e2.path));
  } finally {
    activeBundles--;
    waiting.shift()?.();
  }
}

function flush() {
  flushTimer = 0;
  while (pending.length) void sendBundle(pending.splice(0, BUNDLE_MAX));
}

async function fetchSingle(path: string): Promise<ArrayBuffer | null> {
  // names like "%okn128.bmp" or "#rad085.4ds" must be escaped
  const url = normalizePath(path).split("/").map(encodeURIComponent).join("/");
  const t = performance.now();
  const res = await fetch(`/game/${url}`);
  if (!res.ok) return null;
  const buf = await res.arrayBuffer();
  perf.add("fetch (jednotlivě)", performance.now() - t, buf.byteLength);
  return buf;
}

export function fetchGameFile(path: string): Promise<ArrayBuffer | null> {
  return new Promise((resolve) => {
    pending.push({ path: routePath(path), resolve });
    if (pending.length >= BUNDLE_MAX) flush();
    else if (!flushTimer) flushTimer = window.setTimeout(flush, 4);
  });
}

export interface LoadStats {
  missingTextures: Set<string>;
  missingModels: Set<string>;
  failedModels: Map<string, string>;
}

export const stats: LoadStats = {
  missingTextures: new Set(),
  missingModels: new Set(),
  failedModels: new Map(),
};

// ---------------- Textures ----------------

const textureCache = new Map<string, Promise<THREE.Texture | null>>();

// Baked textures (npm run data): BC1-compressed with ready mipmaps. Used when the GPU supports
// S3TC incl. sRGB (every desktop GPU); otherwise, or when not baked, the BMP is decoded here.
let useBaked = false;
export function setTextureSupport(renderer: THREE.WebGLRenderer, enabled = true) {
  const ext = renderer.extensions;
  useBaked = enabled && ext.has("WEBGL_compressed_texture_s3tc") && ext.has("WEBGL_compressed_texture_s3tc_srgb");
  return useBaked;
}
export const bakedTexturesActive = () => useBaked;

function finishTexture(tex: THREE.Texture, name: string) {
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.anisotropy = 8;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.name = name;
  tex.needsUpdate = true;
  return tex;
}

function textureFromBuffer(buf: ArrayBuffer, name: string, colorKey: boolean, key?: number): THREE.Texture {
  const btx = parseBtx(buf);
  if (btx) {
    perf.add("textury upečené", 0, buf.byteLength);
    const tex = new THREE.CompressedTexture(
      btx.mips.map((m) => ({ data: m.data, width: m.width, height: m.height })) as unknown as ImageData[],
      btx.width,
      btx.height,
      btx.alpha ? THREE.RGBA_S3TC_DXT1_Format : THREE.RGB_S3TC_DXT1_Format,
    );
    tex.generateMipmaps = false;
    // BC1 decodes transparent texels as black → filtered colour = colour × coverage (see patchKeyedEdges)
    if (btx.alpha) tex.userData.blackKeyed = true;
    return finishTexture(tex, name);
  }
  const img = perf.time("BMP dekódování", () => decodeBMP(buf, colorKey, key));
  const tex = new THREE.DataTexture(img.data, img.width, img.height, THREE.RGBAFormat);
  tex.generateMipmaps = true;
  return finishTexture(tex, name);
}

// exact key colours of texture-pack textures (npm run data → maps/colorkeys.json); missing = guess in decodeBMP
let colorKeys: Promise<Map<string, number>> | null = null;
function colorKeyOf(name: string): Promise<number | undefined> {
  if (vanillaData) return Promise.resolve(undefined); // keys belong to the texture pack
  colorKeys ??= fetchGameFile("maps/colorkeys.json").then((buf) => {
    try {
      return new Map(Object.entries(buf ? (JSON.parse(new TextDecoder().decode(buf)) as Record<string, number>) : {}));
    } catch {
      return new Map();
    }
  });
  return colorKeys.then((m) => m.get(name.toLowerCase()));
}

/** decoded BMP as a DataTexture, never the baked version (previews, glTF export) */
export async function loadRawTexture(name: string, colorKey: boolean): Promise<THREE.DataTexture | null> {
  const [buf, key] = await Promise.all([fetchGameFile(`maps/${name}`), colorKey ? colorKeyOf(name) : undefined]);
  if (!buf) return null;
  try {
    const img = /\.tga$/i.test(name) ? decodeTGA(buf) : decodeBMP(buf, colorKey, key);
    const tex = new THREE.DataTexture(img.data, img.width, img.height, THREE.RGBAFormat);
    tex.generateMipmaps = true;
    return finishTexture(tex, name) as THREE.DataTexture;
  } catch {
    return null;
  }
}

/** textures that materials reference but the game itself does not ship (the game shows the diffuse colour) */
export const ABSENT_IN_GAME = new Set(["water_079_c_0000.bmp"]);

/**
 * `compressed = false`: always the decoded BMP – for glows and additive (light) textures, whose smooth dark
 * gradients BC1 turns into visible 4×4 blocks with a green cast (565: green keeps detail where red/blue round to 0)
 */
export function loadTexture(name: string, colorKey: boolean, compressed = true): Promise<THREE.Texture | null> {
  const baked = useBaked && compressed && !vanillaData; // baked textures are made from the modded data
  const key = `${name}|${colorKey ? 1 : 0}|${baked ? 1 : 0}`;
  let p = textureCache.get(key);
  if (!p) {
    p = (async () => {
      if (ABSENT_IN_GAME.has(name.toLowerCase())) return null;
      if (/\.tga$/i.test(name)) {
        // few TGAs in the world (puddle reflections); never baked, decoded here with their alpha
        const buf = await fetchGameFile(`maps/${name}`);
        try {
          if (!buf) throw new Error("missing");
          const img = decodeTGA(buf);
          const tex = new THREE.DataTexture(img.data, img.width, img.height, THREE.RGBAFormat);
          tex.generateMipmaps = true;
          tex.userData.hasAlpha = img.hasAlpha;
          return finishTexture(tex, name);
        } catch {
          stats.missingTextures.add(name);
          return null;
        }
      }
      if (!/\.bmp$/i.test(name)) {
        stats.missingTextures.add(name);
        return null;
      }
      // "tex/<0|1>/name": the dev server answers with the baked .btx if there is one, else the BMP
      const [buf, key] = await Promise.all([
        fetchGameFile(baked ? `tex/${colorKey ? 1 : 0}/${name}` : `maps/${name}`),
        colorKey ? colorKeyOf(name) : undefined,
      ]);
      if (!buf) {
        stats.missingTextures.add(name);
        return null;
      }
      try {
        return textureFromBuffer(buf, name, colorKey, key);
      } catch (e) {
        console.warn(`texture ${name}:`, e);
        stats.missingTextures.add(name);
        return null;
      }
    })();
    textureCache.set(key, p);
  }
  return p;
}

// ---------------- Materials ----------------

const EnvBlend = { Normal: 0x100, Multiply: 0x200, Additive: 0x400 } as const;

// identical material definitions (same textures, flags, colours) share one three.js material,
// which lets the merger put them into the same draw call
const materialCache = new Map<string, Promise<THREE.Material>>();
function buildMaterial(m: Material4DS): Promise<THREE.Material> {
  const key = JSON.stringify(m);
  let p = materialCache.get(key);
  if (!p) materialCache.set(key, (p = createMaterial(m)));
  return p;
}

async function createMaterial(m: Material4DS): Promise<THREE.Material> {
  const f = m.flags;
  const colorKey = (f & MtlFlag.ColorKey) !== 0;
  const additive = (f & MtlFlag.Additive) !== 0;
  const [map, alphaMap, envSrc] = await Promise.all([
    m.diffuseTexture ? loadTexture(m.diffuseTexture, colorKey, !additive) : Promise.resolve(null),
    m.opacityTexture ? loadTexture(m.opacityTexture, false) : Promise.resolve(null),
    m.envTexture && f & MtlFlag.EnvTex ? loadTexture(m.envTexture, false) : Promise.resolve(null),
  ]);
  if (alphaMap) alphaMap.colorSpace = THREE.NoColorSpace;
  let envMap: THREE.Texture | null = null;
  if (envSrc) {
    // environment textures are reflection maps → use them as equirectangular reflections
    envMap = envSrc.clone();
    envMap.mapping = THREE.EquirectangularReflectionMapping;
    envMap.needsUpdate = true;
  }

  const useDiffuseColor = !map || (f & MtlFlag.Colored) !== 0;
  const mat = new THREE.MeshLambertMaterial({
    map,
    alphaMap,
    color: useDiffuseColor ? new THREE.Color().setRGB(...m.diffuse, THREE.SRGBColorSpace) : 0xffffff,
    emissive: new THREE.Color().setRGB(...m.emissive, THREE.SRGBColorSpace),
    side: f & MtlFlag.DoubleSided ? THREE.DoubleSide : THREE.FrontSide,
    opacity: m.opacity,
  });
  // D3D fixed function: texture × (ambient + diffuse + emissive). three adds emissive after the
  // texture multiply, so modulate it with the same texture to match (otherwise glows become squares).
  if (map) mat.emissiveMap = map;
  if (colorKey) mat.alphaTest = 0.5;
  if (colorKey && map?.userData.blackKeyed) useKeyedEdges(mat);
  if (envMap) {
    mat.envMap = envMap;
    mat.reflectivity = THREE.MathUtils.clamp(m.envLevel ?? 0.5, 0, 1);
    mat.combine = f & EnvBlend.Multiply ? THREE.MultiplyOperation : f & EnvBlend.Additive ? THREE.AddOperation : THREE.MixOperation;
  }
  const imageAlpha = !!map?.userData.hasAlpha;
  if (alphaMap || m.opacity < 0.999 || additive || imageAlpha) {
    mat.transparent = true;
    mat.depthWrite = false;
  }
  if (additive) mat.blending = THREE.AdditiveBlending;
  mat.name = m.diffuseTexture ?? "color";
  mat.userData.flags = f;
  mat.userData.source = m;
  if (map && m.animFrames && m.animFrames > 1 && m.diffuseTexture) registerAnimation(mat, m, colorKey);
  return mat;
}

// ---------------- Animated textures (water, signs…) ----------------
// "00test00.bmp" with 20 frames → 00test00.bmp … 00test19.bmp, switched every animDelay ms.

interface AnimatedMaterial {
  material: THREE.MeshLambertMaterial;
  frames: (THREE.Texture | null)[];
  delay: number;
  /** derived materials (lightmapped copies) that show the same frames */
  followers: THREE.MeshBasicMaterial[];
}
const animated: AnimatedMaterial[] = [];

function registerAnimation(material: THREE.MeshLambertMaterial, m: Material4DS, colorKey: boolean) {
  const match = /^(.*?)(\d+)(\.bmp)$/i.exec(m.diffuseTexture!);
  if (!match) return;
  const [, prefix, digits, ext] = match;
  const start = parseInt(digits, 10);
  const entry: AnimatedMaterial = { material, frames: [material.map], delay: Math.max(m.animDelay ?? 100, 16), followers: [] };
  animated.push(entry);
  for (let i = 1; i < m.animFrames!; i++) {
    const name = `${prefix}${String(start + i).padStart(digits.length, "0")}${ext}`;
    loadTexture(name, colorKey, material.blending !== THREE.AdditiveBlending).then((t) => (entry.frames[i] = t));
  }
}

export function updateAnimatedTextures(timeMs: number) {
  for (const a of animated) {
    const tex = a.frames[Math.floor(timeMs / a.delay) % a.frames.length];
    if (tex && a.material.map !== tex) {
      a.material.map = tex;
      a.material.emissiveMap = tex;
      for (const f of a.followers) f.map = tex;
    }
  }
}

/** let `copy` show the animation frames of `source` too */
export function followAnimation(source: THREE.Material, copy: THREE.MeshBasicMaterial) {
  for (const a of animated) if (a.material === source) a.followers.push(copy);
}

// ---------------- Colour-keyed edges of BC1 textures ----------------
// Transparent BC1 texels are black, so bilinear filtering darkens the visible rim of leaves, fences and wheels
// (colour × coverage, like premultiplied alpha). Dividing by the filtered alpha restores the colour; alphaTest 0.5
// discards everything below, so the division never amplifies more than 2×.

export function patchKeyedEdges(shader: THREE.WebGLProgramParametersWithUniforms) {
  shader.fragmentShader = shader.fragmentShader
    .replace("#include <map_fragment>", "#include <map_fragment>\n#ifdef USE_MAP\n\tdiffuseColor.rgb /= max( sampledDiffuseColor.a, 0.5 );\n#endif")
    .replace(
      "#include <emissivemap_fragment>",
      "#include <emissivemap_fragment>\n#ifdef USE_EMISSIVEMAP\n\ttotalEmissiveRadiance /= max( emissiveColor.a, 0.5 );\n#endif",
    );
}

/** apply the edge fix to a material (or a copy of one) whose map is a colour-keyed BC1 texture */
export function useKeyedEdges(mat: THREE.Material) {
  mat.userData.keyedEdges = true;
  mat.onBeforeCompile = patchKeyedEdges;
  mat.customProgramCacheKey = () => "keyed-edges";
}

// ---------------- Billboards ----------------
// Vertex shader rotates the quad (authored in the local XY plane) towards the camera:
// axis 0/1 = cylindrical around that local axis (trees use Y), 2 = spherical (lamp glows).

const billboardCache = new Map<THREE.Material, Map<number, THREE.Material>>();

function billboardMaterial(base: THREE.Material, axis: number): THREE.Material {
  let byAxis = billboardCache.get(base);
  if (!byAxis) billboardCache.set(base, (byAxis = new Map()));
  let m = byAxis.get(axis);
  if (m) return m;
  m = base.clone();
  m.side = THREE.DoubleSide;
  const keyed = !!base.userData.keyedEdges;
  m.onBeforeCompile = (shader) => {
    if (keyed) patchKeyedEdges(shader);
    shader.vertexShader = shader.vertexShader.replace(
      "#include <project_vertex>",
      /* glsl */ `
      #ifdef USE_INSTANCING
        mat4 bbM = modelMatrix * instanceMatrix;
      #else
        mat4 bbM = modelMatrix;
      #endif
      vec3 bbO = (bbM * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
      vec3 bbToCam = cameraPosition - bbO;
      float bbSx = length(bbM[0].xyz);
      float bbSy = length(bbM[1].xyz);
      vec3 bbWorld;
      #if ${axis === 2 ? 1 : 0}
        vec3 bbF = normalize(bbToCam);
        vec3 bbR = normalize(cross(vec3(0.0, 1.0, 0.0), bbF));
        vec3 bbU = cross(bbF, bbR);
        bbWorld = bbO + bbR * transformed.x * bbSx + bbU * transformed.y * bbSy;
      #else
        vec3 bbU = normalize(bbM[${axis === 0 ? 0 : 1}].xyz);
        vec3 bbF = normalize(bbToCam - bbU * dot(bbToCam, bbU));
        vec3 bbR = normalize(cross(bbU, bbF));
        bbWorld = bbO + bbR * transformed.${axis === 0 ? "y" : "x"} * ${axis === 0 ? "bbSy" : "bbSx"} + bbU * transformed.${axis === 0 ? "x" : "y"} * ${axis === 0 ? "bbSx" : "bbSy"};
      #endif
      vec4 mvPosition = viewMatrix * vec4(bbWorld, 1.0);
      gl_Position = projectionMatrix * mvPosition;
      `,
    );
  };
  m.customProgramCacheKey = () => `billboard${axis}${keyed ? "-keyed" : ""}`;
  byAxis.set(axis, m);
  return m;
}

// ---------------- Models ----------------

/** One renderable part of a model: geometry + materials + transform relative to the model root. */
export interface PartLod {
  geometry: THREE.BufferGeometry;
  materials: THREE.Material[];
  /** squared camera distance up to which this LOD is used (Infinity for the last one) */
  maxDistSq: number;
  /** index of the LOD in the 4DS frame (empty LODs are skipped, so it can differ from the array index) */
  source: number;
}

export interface ModelPart {
  name: string;
  lods: PartLod[];
  matrix: THREE.Matrix4;
  /** original LODs when `lods` were replaced (lightmaps); vertex order matches the 4DS (collisions use it) */
  baseLods?: PartLod[];
  /** 0/1/2 = billboard rotating around that local axis (2 = fully camera-facing), undefined = normal mesh */
  billboardAxis?: number;
  frame: Frame4DS;
}

/** Lens-flare / glow sprite of a model (lamps, car lights). */
export interface ModelGlow {
  matrix: THREE.Matrix4; // model space
  /** index of the 4DS frame that owns the glow */
  frameIndex: number;
  texture: THREE.Texture;
  size: number;
}

export interface ModelTemplate {
  name: string;
  parts: ModelPart[];
  glows: ModelGlow[];
  /**
   * car lamp glows (BILLBOARD* quads with 2clgl.bmp – headlights – or 2cbgl.bmp – tail lights, indicators):
   * the game shows them only with the lights on, so they are kept out of `parts` (see carLights.ts)
   */
  lampGlows: ModelPart[];
  /**
   * visual frames switched off in the file (culling flag bit 0 clear): collision walls ("kolize"),
   * occluders, sector helpers… – never drawn, kept for tree.klz links that reference them
   */
  hiddenParts: ModelPart[];
  /** model-space matrix of every named frame (for parenting scene2 objects to scene.4ds frames) */
  frameMatrices: Map<string, THREE.Matrix4>;
  raw: Model4DS;
  /** free-form flags of later processing (e.g. lightmaps applied) */
  userData?: Record<string, unknown>;
  /** three.js material per 4DS material (index = materialId - 1) */
  materials: THREE.Material[];
  /** characters: bind-pose geometry of the skinned frame (LOD 0) with skinIndex / skinWeight for animation */
  skin?: SkinTemplate;
}

export interface SkinTemplate {
  frame: Frame4DS;
  geometry: THREE.BufferGeometry;
  materials: THREE.Material[];
  /** number of joints; index boneCount = the skinned frame itself */
  boneCount: number;
  /** human skeleton (back1, l_foot…) → the game's character animations fit */
  human: boolean;
  /** morph target index of the open mouth (head morph channel 0, target 1), for lip-sync (speech.ts) */
  mouth?: number;
}

/**
 * Open-mouth morph of a character head (SingleMorph: channel 0 = mouth, target 0 = rest, 1 = jaw open) as a relative
 * morph target of the skinned geometry. Weight 0 leaves the mesh exactly as before.
 */
function mouthMorph(geometry: THREE.BufferGeometry, frame: Frame4DS, lod: Lod): number | undefined {
  const morph = frame.morph;
  const ch = morph?.lods[0]?.[0];
  if (!morph || !ch || ch.count === 0 || morph.targets < 2) return undefined;
  const n = lod.vertexCount;
  const dp = new Float32Array(n * 3);
  const dn = new Float32Array(n * 3);
  for (let i = 0; i < ch.count; i++) {
    const vi = ch.indices ? ch.indices[i] : i;
    if (vi >= n) continue;
    const o = (i * morph.targets + 1) * 6;
    for (let k = 0; k < 3; k++) {
      dp[vi * 3 + k] = ch.data[o + k] - lod.vertices[vi * 8 + k];
      dn[vi * 3 + k] = ch.data[o + 3 + k] - lod.vertices[vi * 8 + 3 + k];
    }
  }
  geometry.morphAttributes.position = [new THREE.BufferAttribute(dp, 3)];
  geometry.morphAttributes.normal = [new THREE.BufferAttribute(dn, 3)];
  geometry.morphTargetsRelative = true;
  return 0;
}

const modelCache = new Map<string, Promise<ModelTemplate | null>>();

export function frameLocalMatrix(f: { position: number[]; rotation: number[]; scale: number[] }): THREE.Matrix4 {
  return new THREE.Matrix4().compose(
    new THREE.Vector3(f.position[0], f.position[1], f.position[2]),
    // LS3D stores the inverse rotation compared to three.js → conjugate
    // (verified on scene.4ds frames tilted 90° around X, e.g. the bridges in FREERIDE)
    new THREE.Quaternion(-f.rotation[0], -f.rotation[1], -f.rotation[2], f.rotation[3]),
    new THREE.Vector3(f.scale[0], f.scale[1], f.scale[2]),
  );
}

/** Builds the geometry of one LOD; only face groups for which keep() is true get a draw group. */
function buildGeometry(lod: Lod | undefined, keep: (fg: Lod["faceGroups"][number]) => boolean): THREE.BufferGeometry | null {
  if (!lod || lod.vertexCount === 0) return null;
  const groups = lod.faceGroups.filter(keep);
  if (!groups.length) return null;
  const ib = new THREE.InterleavedBuffer(lod.vertices, 8);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.InterleavedBufferAttribute(ib, 3, 0));
  g.setAttribute("normal", new THREE.InterleavedBufferAttribute(ib, 3, 3));
  g.setAttribute("uv", new THREE.InterleavedBufferAttribute(ib, 2, 6));
  let total = 0;
  for (const fg of groups) total += fg.indices.length;
  const index = new Uint16Array(total);
  let o = 0;
  groups.forEach((fg, i) => {
    index.set(fg.indices, o);
    g.addGroup(o, fg.indices.length, i);
    o += fg.indices.length;
  });
  g.setIndex(new THREE.BufferAttribute(index, 1));
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

/** Frames that should never be rendered (collision helpers etc.). */
function isHelperFrame(f: Frame4DS): boolean {
  const n = f.name.toLowerCase();
  // wcol* / LLwcol* = invisible collision walls along roads, $* = helpers
  return n.includes("wcol") || n.startsWith("$");
}

// Characters are stored in the bind pose (T-pose); the game always plays an animation on them.
// The viewer bakes the first frame of the standing animation into the mesh instead.
const STAND_ANIM = "anims/stuj.5ds";
let standAnim: Promise<Anim5DS | null> | null = null;
function loadStandAnim(): Promise<Anim5DS | null> {
  return (standAnim ??= fetchGameFile(STAND_ANIM).then((buf) => {
    if (!buf) return null;
    try {
      return parse5DS(buf);
    } catch (e) {
      console.warn(`${STAND_ANIM}:`, e);
      return null;
    }
  }));
}

export function loadModel(path: string): Promise<ModelTemplate | null> {
  const key = path.toLowerCase();
  let p = modelCache.get(key);
  if (!p) {
    p = (async () => {
      const buf = await fetchGameFile(key);
      if (!buf) {
        stats.missingModels.add(key);
        return null;
      }
      let raw: Model4DS;
      try {
        raw = perf.time("4DS parsování", () => parse4DS(buf));
      } catch (e) {
        stats.failedModels.set(key, String(e));
        console.warn(`model ${key}:`, e);
        return null;
      }
      const materials = await Promise.all(raw.materials.map(buildMaterial));
      const pose = raw.frames.some((f) => f.skin) ? await loadStandAnim() : null;
      // Faces without a material are invisible in the game (collision walls, helper quads) → not rendered.
      const materialOf = (fg: { materialId: number }) => (fg.materialId > 0 ? materials[fg.materialId - 1] : undefined);

      // model-space matrices
      const world: THREE.Matrix4[] = [];
      const frameMatrices = new Map<string, THREE.Matrix4>();
      for (const f of raw.frames) {
        const local = frameLocalMatrix(f);
        const m = f.parentId > 0 && world[f.parentId - 1] ? world[f.parentId - 1].clone().multiply(local) : local;
        world.push(m);
        frameMatrices.set(f.name, m);
      }

      const lodsByFrame = new Map<number, PartLod[]>();
      const parts: ModelPart[] = [];
      const lampGlows: ModelPart[] = [];
      const hiddenParts: ModelPart[] = [];
      for (const f of raw.frames) {
        if (f.type !== FrameType.Visual || !f.lods || isHelperFrame(f)) continue;
        const sourceIndex = f.instanceId || f.index;
        let lods = lodsByFrame.get(sourceIndex);
        if (!lods) {
          const source = raw.frames[sourceIndex - 1];
          lods = [];
          for (const [i, sourceLod] of (source?.lods ?? []).entries()) {
            let lod = sourceLod;
            if (pose && source.skin) {
              const posed = poseVertices(raw, source, i, pose, 0);
              if (posed) lod = { ...sourceLod, vertices: posed };
            }
            const geometry = perf.time("geometrie (three.js)", () => buildGeometry(lod, (fg) => !!materialOf(fg)));
            if (!geometry) continue;
            const isLast = i === source.lods!.length - 1;
            lods.push({
              geometry,
              materials: lod.faceGroups.map(materialOf).filter((m): m is THREE.Material => !!m),
              maxDistSq: isLast || lod.distance <= 0 ? Infinity : lod.distance,
              source: i,
            });
          }
          lodsByFrame.set(sourceIndex, lods);
        }
        if (!lods.length) continue;
        let billboardAxis: number | undefined;
        if (f.visualType === VisualType.Billboard) {
          billboardAxis = f.billboardAxis ?? 1;
          lods = lods.map((l) => ({ ...l, materials: l.materials.map((m) => billboardMaterial(m, billboardAxis!)) }));
        }
        const part = { name: f.name, lods, matrix: world[f.index - 1], billboardAxis, frame: f };
        if (!(f.cullingFlags & 1)) hiddenParts.push(part);
        else if (/^billboard/i.test(f.name) && lods[0].materials.some((m) => /^2c[bl]gl/i.test(m.name))) lampGlows.push(part);
        else parts.push(part);
      }
      // glow sprites: textures of the referenced materials, additive
      const glows: ModelGlow[] = [];
      for (const f of raw.frames) {
        if (!f.glows?.length) continue;
        for (const g of f.glows) {
          const src = raw.materials[g.materialId - 1];
          if (!src?.diffuseTexture) continue;
          const tex = await loadTexture(src.diffuseTexture, false, false);
          if (tex) glows.push({ matrix: world[f.index - 1], frameIndex: f.index, texture: tex, size: 3 * Math.max(0.3, g.position || 1) });
          break; // first glow of a lens is the main halo
        }
      }
      let skin: SkinTemplate | undefined;
      const skinFrame = raw.frames.find((f) => f.skin?.length && f.lods?.length && !isHelperFrame(f));
      if (skinFrame) {
        const lod = skinFrame.lods![0];
        const geometry = buildGeometry(lod, (fg) => !!materialOf(fg));
        const attrs = geometry && skinAttributes(skinFrame, 0);
        if (geometry && attrs) {
          geometry.setAttribute("skinIndex", attrs.index);
          geometry.setAttribute("skinWeight", attrs.weight);
          const mouth = mouthMorph(geometry, skinFrame, lod);
          skin = {
            frame: skinFrame,
            geometry,
            materials: lod.faceGroups.map(materialOf).filter((m): m is THREE.Material => !!m),
            boneCount: skinFrame.skin![0].bones.length,
            human: ["back1", "l_foot", "r_foot"].every((n) => raw.frames.some((f) => f.type === FrameType.Joint && f.name.toLowerCase() === n)),
            mouth,
          };
        }
      }
      return { name: key, parts, glows, lampGlows, hiddenParts, frameMatrices, raw, materials, skin };
    })();
    modelCache.set(key, p);
  }
  return p;
}
