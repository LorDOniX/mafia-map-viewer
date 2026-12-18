import * as THREE from "three";
import { fetchGameFile, loadTexture } from "./assets.ts";
import { parse4DS, MtlFlag } from "../formats/fourds.ts";
import { parseEffectsBin, parseEffectsTbl, type EffectDef, type ParticleEmitter } from "../formats/effects.ts";

/**
 * Particle effects the mission places at start (missions/*\/effects.bin): chimney smoke, fires, the fountain,
 * steam of the locomotives. Setup from tables/effects.tbl, sprites from the effect's model (one quad per emitter).
 * Lives under the mirrored mission root → everything in mission space. Particles are camera-facing quads.
 */

interface Sprite {
  frames: (THREE.Texture | null)[];
  /** seconds per frame (animated flames) */
  delay: number;
  alphaMap: THREE.Texture | null;
  additive: boolean;
  /** size of the quad in the model (1 m for most, 0.5 m for some) */
  extent: number;
}

let table: Promise<EffectDef[]> | null = null;
function effectTable(): Promise<EffectDef[]> {
  table ??= fetchGameFile("tables/effects.tbl").then((b) => (b ? parseEffectsTbl(b) : []));
  return table;
}

const models = new Map<string, Promise<ReturnType<typeof parse4DS> | null>>();
function effectModel(file: string) {
  let p = models.get(file);
  if (!p) {
    p = fetchGameFile(`models/${file}`).then((b) => {
      try {
        return b ? parse4DS(b) : null;
      } catch {
        return null;
      }
    });
    models.set(file, p);
  }
  return p;
}

async function loadSprite(file: string, mesh: string): Promise<Sprite | null> {
  const model = await effectModel(file);
  const frame = model?.frames.find((f) => f.name.toLowerCase() === mesh.toLowerCase());
  const lod = frame?.lods?.[0];
  const mtl = lod && model!.materials[(lod.faceGroups[0]?.materialId ?? 0) - 1];
  if (!lod || !mtl?.diffuseTexture) return null;
  let r = 0;
  for (let i = 0; i < lod.vertexCount; i++) for (let k = 0; k < 3; k++) r = Math.max(r, Math.abs(lod.vertices[i * 8 + k]));
  const extent = 2 * r * Math.max(...frame!.scale);
  const additive = (mtl.flags & MtlFlag.Additive) !== 0;
  const colorKey = (mtl.flags & MtlFlag.ColorKey) !== 0;
  const names = [mtl.diffuseTexture];
  const anim = /^(.*?)(\d+)(\.bmp)$/i.exec(mtl.diffuseTexture);
  if (anim && (mtl.animFrames ?? 0) > 1) {
    const [, prefix, digits, ext] = anim;
    for (let i = 1; i < mtl.animFrames!; i++) names.push(`${prefix}${String(parseInt(digits, 10) + i).padStart(digits.length, "0")}${ext}`);
  }
  // uncompressed: BC1 turns the soft smoke gradients into blocks
  const [alphaMap, ...frames] = await Promise.all([
    mtl.opacityTexture ? loadTexture(mtl.opacityTexture, false, false) : Promise.resolve(null),
    ...names.map((n) => loadTexture(n, colorKey, false)),
  ]);
  if (!frames[0]) return null;
  if (alphaMap) alphaMap.colorSpace = THREE.NoColorSpace;
  return { frames, delay: Math.max(mtl.animDelay ?? 100, 16) / 1000, alphaMap, additive, extent };
}

const VERT = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
attribute vec3 iPos;
attribute vec3 iMisc; // size, alpha, rotation
varying vec2 vUv;
varying float vAlpha;
void main() {
  vec4 mvPosition = modelViewMatrix * vec4(iPos, 1.0);
  float c = cos(iMisc.z), s = sin(iMisc.z);
  vec2 p = position.xy * iMisc.x;
  mvPosition.xy += vec2(c * p.x - s * p.y, s * p.x + c * p.y);
  gl_Position = projectionMatrix * mvPosition;
  #include <logdepthbuf_vertex>
  vUv = uv;
  vAlpha = iMisc.y;
  #include <fog_vertex>
}`;

const FRAG = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
uniform sampler2D map;
uniform sampler2D alphaMap;
uniform bool useAlphaMap;
uniform bool additive;
uniform float light;
varying vec2 vUv;
varying float vAlpha;
void main() {
  #include <logdepthbuf_fragment>
  vec4 t = texture2D(map, vUv);
  float a = vAlpha * (useAlphaMap ? texture2D(alphaMap, vUv).g : t.a);
  if (a < 0.004) discard;
  gl_FragColor = vec4(t.rgb * (additive ? 1.0 : light), a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  vec3 lit = gl_FragColor.rgb;
  #include <fog_fragment>
  // additive light fades out in fog instead of turning into fog colour
  #ifdef USE_FOG
  if (additive) gl_FragColor = vec4(lit, a * (1.0 - fogFactor));
  #endif
}`;

let quad: THREE.BufferGeometry | null = null;
function baseQuad() {
  if (!quad) {
    quad = new THREE.BufferGeometry();
    quad.setAttribute("position", new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
    // the effect models map (-0.5,-0.5) to v = 1
    quad.setAttribute("uv", new THREE.Float32BufferAttribute([0, 1, 1, 1, 1, 0, 0, 0], 2));
    quad.setIndex([0, 1, 2, 0, 2, 3]);
  }
  return quad;
}

const rnd = () => Math.random() * 2 - 1;

class EmitterRun {
  readonly mesh: THREE.Mesh;
  private readonly material: THREE.ShaderMaterial;
  private readonly iPos: THREE.InstancedBufferAttribute;
  private readonly iMisc: THREE.InstancedBufferAttribute;
  private readonly max: number;
  private readonly life: number;
  // particle state, struct of arrays
  private readonly pos: Float32Array;
  private readonly vel: Float32Array;
  private readonly age: Float32Array;
  private readonly rot: Float32Array;
  private readonly rSize: Float32Array;
  private readonly rAlpha: Float32Array;
  private count = 0;
  private time = 0;
  private pending = 0;
  private order: number[] = [];
  private depth: Float32Array;
  private readonly em: ParticleEmitter;
  private readonly sprite: Sprite;
  private readonly matrix: THREE.Matrix4;
  private readonly loop: boolean;
  /** one-off effect (a bullet hit, a muzzle flash): one burst of particles, then it ends */
  private readonly burstMode: boolean;
  private burstDone = false;

  constructor(em: ParticleEmitter, sprite: Sprite, matrix: THREE.Matrix4, loop: boolean, burst = false) {
    this.em = em;
    this.sprite = sprite;
    this.matrix = matrix;
    this.loop = loop;
    this.burstMode = burst;
    this.life = em.keys.reduce((s, k) => s + k.duration, 0) || 1;
    this.max = Math.min(2000, Math.ceil(em.rate * this.life * 1.2) + (burst ? 64 : 4));
    this.pos = new Float32Array(this.max * 3);
    this.vel = new Float32Array(this.max * 3);
    this.age = new Float32Array(this.max);
    this.rot = new Float32Array(this.max);
    this.rSize = new Float32Array(this.max);
    this.rAlpha = new Float32Array(this.max);
    this.depth = new Float32Array(this.max);
    const geo = new THREE.InstancedBufferGeometry();
    const q = baseQuad();
    geo.index = q.index;
    geo.setAttribute("position", q.getAttribute("position"));
    geo.setAttribute("uv", q.getAttribute("uv"));
    this.iPos = new THREE.InstancedBufferAttribute(new Float32Array(this.max * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.iMisc = new THREE.InstancedBufferAttribute(new Float32Array(this.max * 3), 3).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute("iPos", this.iPos);
    geo.setAttribute("iMisc", this.iMisc);
    geo.instanceCount = 0;
    this.material = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.merge([
        THREE.UniformsLib.fog,
        { map: { value: null }, alphaMap: { value: null }, useAlphaMap: { value: false }, additive: { value: false }, light: { value: 1 } },
      ]),
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      fog: true,
      side: THREE.DoubleSide,
      blending: sprite.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    this.material.uniforms.map.value = sprite.frames[0];
    this.material.uniforms.alphaMap.value = sprite.alphaMap;
    this.material.uniforms.useAlphaMap.value = !!sprite.alphaMap;
    this.material.uniforms.additive.value = sprite.additive;
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.name = `effect ${em.name || em.mesh}`;
  }

  private spawn() {
    if (this.count >= this.max) return;
    const i = this.count++;
    const em = this.em;
    const p = new THREE.Vector3(em.offset[0] + rnd() * em.offsetSpread[0], em.offset[1] + rnd() * em.offsetSpread[1], em.offset[2] + rnd() * em.offsetSpread[2]).applyMatrix4(this.matrix);
    const v = new THREE.Vector3(em.velocity[0] + rnd() * em.velocitySpread[0], em.velocity[1] + rnd() * em.velocitySpread[1], em.velocity[2] + rnd() * em.velocitySpread[2]).applyMatrix3(new THREE.Matrix3().setFromMatrix4(this.matrix));
    p.toArray(this.pos, i * 3);
    v.toArray(this.vel, i * 3);
    this.age[i] = 0;
    this.rot[i] = Math.random() * Math.PI * 2;
    this.rSize[i] = rnd();
    this.rAlpha[i] = rnd();
  }

  update(dt: number, light: number, viewPos: THREE.Vector3) {
    const em = this.em;
    this.time += dt;
    let t = this.time - em.delay;
    if (this.loop && em.emitTime > 0 && t > em.emitTime + this.life + 2) {
      // one-off effects (a fading fire) start again, so the viewer keeps showing them
      this.time = em.delay;
      t = 0;
    }
    if (this.burstMode) {
      if (!this.burstDone) {
        this.burstDone = true;
        const n = Math.round(em.burst + rnd() * em.burstSpread + em.rate * Math.min(em.emitTime, 0.5));
        for (let i = 0; i < Math.max(1, n); i++) this.spawn();
      }
    } else if (t >= 0 && (em.emitTime <= 0 || t < em.emitTime)) {
      this.pending += em.rate * dt;
      while (this.pending >= 1) {
        this.pending--;
        this.spawn();
      }
    }
    const keys = em.keys;
    for (let i = 0; i < this.count; i++) {
      const a = (this.age[i] += dt);
      if (a >= this.life) {
        // swap-remove
        const last = --this.count;
        this.pos.copyWithin(i * 3, last * 3, last * 3 + 3);
        this.vel.copyWithin(i * 3, last * 3, last * 3 + 3);
        this.age[i] = this.age[last];
        this.rot[i] = this.rot[last];
        this.rSize[i] = this.rSize[last];
        this.rAlpha[i] = this.rAlpha[last];
        i--;
        continue;
      }
      let k = 0;
      let start = 0;
      while (k < keys.length - 1 && a > start + keys[k].duration) start += keys[k++].duration;
      const key = keys[k];
      if (key?.gravity) this.vel[i * 3 + 1] -= key.gravity * dt;
      this.pos[i * 3] += this.vel[i * 3] * dt;
      this.pos[i * 3 + 1] += this.vel[i * 3 + 1] * dt;
      this.pos[i * 3 + 2] += this.vel[i * 3 + 2] * dt;
      if (key) this.rot[i] += key.spin * dt;
    }
    // back to front (alpha blending without depth writes)
    this.order.length = this.count;
    for (let i = 0; i < this.count; i++) {
      this.order[i] = i;
      const dx = this.pos[i * 3] - viewPos.x, dy = this.pos[i * 3 + 1] - viewPos.y, dz = this.pos[i * 3 + 2] - viewPos.z;
      this.depth[i] = dx * dx + dy * dy + dz * dz;
    }
    if (!this.sprite.additive) this.order.sort((x, y) => this.depth[y] - this.depth[x]);
    const P = this.iPos.array as Float32Array;
    const M = this.iMisc.array as Float32Array;
    for (let n = 0; n < this.count; n++) {
      const i = this.order[n];
      const a = this.age[i];
      // interpolate size / alpha from the emitter's start values through the keyframes
      let s0 = em.size + em.sizeSpread * this.rSize[i];
      let a0 = em.alpha + em.alphaSpread * this.rAlpha[i];
      let size = s0;
      let alpha = a0;
      let start = 0;
      for (const key of keys) {
        const s1 = key.size + key.sizeSpread * this.rSize[i];
        const f = key.duration > 0 ? (a - start) / key.duration : 1;
        if (f <= 1) {
          size = s0 + (s1 - s0) * Math.max(0, f);
          alpha = a0 + (key.alpha - a0) * Math.max(0, f);
          break;
        }
        size = s0 = s1;
        alpha = a0 = key.alpha;
        start += key.duration;
      }
      P[n * 3] = this.pos[i * 3];
      P[n * 3 + 1] = this.pos[i * 3 + 1];
      P[n * 3 + 2] = this.pos[i * 3 + 2];
      M[n * 3] = Math.max(0, size) * this.sprite.extent;
      M[n * 3 + 1] = THREE.MathUtils.clamp(alpha, 0, 1);
      M[n * 3 + 2] = this.rot[i];
    }
    this.iPos.needsUpdate = true;
    this.iMisc.needsUpdate = true;
    (this.mesh.geometry as THREE.InstancedBufferGeometry).instanceCount = this.count;
    const frames = this.sprite.frames;
    if (frames.length > 1) {
      const tex = frames[Math.floor(this.time / this.sprite.delay) % frames.length];
      if (tex) this.material.uniforms.map.value = tex;
    }
    this.material.uniforms.light.value = light;
  }

  get finished(): boolean {
    return this.burstMode && this.burstDone && this.count === 0;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}

export class MissionParticles {
  readonly group = new THREE.Group();
  private emitters: EmitterRun[] = [];
  /** number of placed effects / of those that have particles */
  placed = 0;
  /** brightness of the (not additive) particles, 1 = day */
  light = 1;
  private readonly _view = new THREE.Vector3();
  private readonly root: THREE.Object3D;

  /** one-off effects (shooting): shown even with the mission's own effects switched off */
  private readonly burstGroup = new THREE.Group();
  private bursts: EmitterRun[] = [];

  constructor(root: THREE.Object3D) {
    this.root = root;
    this.group.name = "particles";
    this.burstGroup.name = "particle bursts";
    root.add(this.group, this.burstGroup);
  }

  /**
   * One-off effect of tables/effects.tbl (id = line of effects.txt: 0 blood, 1 hit_stonewall, 14 pistol_muzzle_flash_day…)
   * at matrix (mission space; the effect's +z = surface normal / shot direction).
   */
  async burst(id: number, matrix: THREE.Matrix4) {
    const def = (await effectTable())[id];
    if (!def) return;
    for (const em of def.emitters) {
      const sprite = await loadSprite(def.model, em.mesh);
      if (!sprite) continue;
      const run = new EmitterRun(em, sprite, matrix, false, true);
      this.bursts.push(run);
      this.burstGroup.add(run.mesh);
    }
  }

  async load(mission: string) {
    const [buf, defs] = await Promise.all([fetchGameFile(`missions/${mission}/effects.bin`), effectTable()]);
    const placed = buf ? parseEffectsBin(buf) : [];
    this.placed = placed.length;
    for (const e of placed) {
      const def = defs[e.id];
      if (!def) continue;
      const matrix = new THREE.Matrix4().fromArray(e.matrix);
      for (const em of def.emitters) {
        if (em.rate <= 0) continue;
        const sprite = await loadSprite(def.model, em.mesh);
        if (!sprite) continue;
        const run = new EmitterRun(em, sprite, matrix, true);
        // warm up, so smoke is already there when the mission opens
        for (let i = 0; i < 40; i++) run.update(0.1, this.light, this._view);
        this.emitters.push(run);
        this.group.add(run.mesh);
      }
    }
  }

  get emitterCount() {
    return this.emitters.length;
  }

  update(dt: number, camera: THREE.Camera) {
    this.root.worldToLocal(this._view.copy(camera.position));
    if (this.bursts.length) {
      for (const e of this.bursts) e.update(dt, this.light, this._view);
      for (const e of this.bursts.filter((x) => x.finished)) {
        e.mesh.removeFromParent();
        e.dispose();
      }
      this.bursts = this.bursts.filter((x) => !x.finished);
    }
    if (!this.group.visible) return;
    for (const e of this.emitters) e.update(dt, this.light, this._view);
  }

  dispose() {
    for (const e of [...this.emitters, ...this.bursts]) e.dispose();
    this.emitters = [];
    this.bursts = [];
    this.group.removeFromParent();
    this.burstGroup.removeFromParent();
  }
}
