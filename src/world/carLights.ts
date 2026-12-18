// Car lights at night. Car models carry their own lamp glows: BILLBOARD* quads with the textures
// 2clgl.bmp (white – the headlights, frames LIGHTRE* = "reflektor") and 2cbgl.bmp (red/orange – the tail
// lights LIGHTBI* at the back; the orange LIGHTIN* at the front are indicators and stay off), and a
// PROJECTOR dummy the headlights shine from. At night the moving cars (traffic, the player's car) get:
//  * the glows, drawn as additive points with the game's glow textures (one draw call per colour)
//  * a light beam on the road in front of them (an additive gradient, one instanced draw call)
//  * the player's car also a real spot light, so other cars, people and unlit models in front of it light up
// The city's lightmapped surfaces are unlit materials, which is why the beam is painted on the road.
import * as THREE from "three";
import { loadTexture, type ModelTemplate } from "./assets.ts";

interface LightInfo {
  head: THREE.Vector3[];
  tail: THREE.Vector3[];
  /** where the beam starts (model space, on the ground) and how wide the car is */
  front: number;
  width: number;
  projector: THREE.Vector3;
}

const infoCache = new WeakMap<ModelTemplate, LightInfo | null>();

/** lamp positions of a car model (model space: +z forward, y up, origin on the ground) */
export function carLightInfo(tpl: ModelTemplate): LightInfo | null {
  if (infoCache.has(tpl)) return infoCache.get(tpl)!;
  const head: THREE.Vector3[] = [];
  const tail: THREE.Vector3[] = [];
  let front = -Infinity;
  let width = 0;
  for (const part of tpl.parts) {
    const lod = part.lods[0];
    if (!lod || part.billboardAxis !== undefined || /^wh[lr]/i.test(part.name)) continue;
    lod.geometry.computeBoundingBox();
    const bb = lod.geometry.boundingBox!.clone().applyMatrix4(part.matrix);
    front = Math.max(front, bb.max.z);
    width = Math.max(width, bb.max.x - bb.min.x);
  }
  for (const part of tpl.lampGlows) {
    const p = new THREE.Vector3().setFromMatrixPosition(part.matrix);
    const tex = part.lods[0]?.materials.map((m) => m.name).join(" ").toLowerCase() ?? "";
    if (tex.includes("2clgl")) head.push(p);
    else if (tex.includes("2cbgl") && p.z < 0) tail.push(p);
  }
  let info: LightInfo | null = null;
  if (head.length) {
    const projector = new THREE.Vector3();
    for (const h of head) projector.add(h);
    projector.divideScalar(head.length);
    info = { head, tail, front: Number.isFinite(front) ? front : projector.z, width: width || 1.8, projector };
  }
  infoCache.set(tpl, info);
  return info;
}

export interface LitCar {
  tpl: ModelTemplate;
  /** model → mission space */
  matrix: THREE.Matrix4;
}

const MAX_GLOWS = 512;
const MAX_BEAMS = 160;

/** additive gradient for the beam: bright near the car, fading with distance and to the sides */
function beamTexture(): THREE.Texture {
  const w = 64;
  const h = 128;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  const img = g.createImageData(w, h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const v = y / (h - 1); // 0 at the car → 1 far
      const u = (x / (w - 1)) * 2 - 1;
      const along = Math.min(1, 0.45 + v * 4) * Math.pow(1 - v, 1.4);
      const across = Math.pow(Math.max(0, 1 - u * u), 1.5);
      const a = along * across;
      const i = (y * w + x) * 4;
      img.data[i] = 255 * a;
      img.data[i + 1] = 238 * a;
      img.data[i + 2] = 200 * a;
      img.data[i + 3] = 255;
    }
  g.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.flipY = false; // canvas row 0 = at the car = uv v 0
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** trapezoid on the ground from z0 (width w0) to z1 (width w1), uv v 0 → 1 along */
function beamGeometry(z0: number, z1: number, w0: number, w1: number): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  const pos = [-w0 / 2, 0, z0, w0 / 2, 0, z0, -w1 / 2, 0, z1, w1 / 2, 0, z1];
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2));
  g.setIndex([0, 2, 1, 1, 2, 3]);
  return g;
}

export class CarLights {
  /** lives under the mission root (mission space) */
  readonly group = new THREE.Group();
  private readonly head: THREE.Points;
  private readonly tail: THREE.Points;
  private readonly beams: THREE.InstancedMesh;
  private readonly spot = new THREE.SpotLight(0xfff0d0, 0, 45, 0.5, 0.55, 1.3);
  private readonly _m = new THREE.Matrix4();
  private readonly _v = new THREE.Vector3();
  private readonly _off = new THREE.Matrix4();

  constructor() {
    this.group.name = "světla aut";
    const points = (size: number, color: number) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(MAX_GLOWS * 3), 3).setUsage(THREE.DynamicDrawUsage));
      geo.setDrawRange(0, 0);
      const mat = new THREE.PointsMaterial({ size, color, sizeAttenuation: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false });
      const p = new THREE.Points(geo, mat);
      p.frustumCulled = false;
      p.renderOrder = 5;
      return p;
    };
    this.head = points(0.95, 0xffffff);
    this.tail = points(0.7, 0xffffff);
    for (const [pts, file] of [[this.head, "2clgl.bmp"], [this.tail, "2cbgl.bmp"]] as const)
      void loadTexture(file, false, false).then((t) => {
        const m = pts.material as THREE.PointsMaterial;
        if (!t) return;
        m.map = t;
        m.needsUpdate = true;
      });
    const beamMat = new THREE.MeshBasicMaterial({ map: beamTexture(), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: true, side: THREE.DoubleSide });
    this.beams = new THREE.InstancedMesh(beamGeometry(0.3, 17, 2.2, 7.5), beamMat, MAX_BEAMS);
    this.beams.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.beams.frustumCulled = false;
    this.beams.count = 0;
    this.beams.renderOrder = 4;
    this.spot.position.set(0, 1, 0);
    // the spot light stays in the scene (intensity 0 by day): a changing light count recompiles every material
    this.group.add(this.head, this.tail, this.beams, this.spot, this.spot.target);
    this.setVisible(false);
  }

  /**
   * level 0 (day) … 1 (night); `cars` = moving cars, `player` = the driven car (also gets the spot light),
   * `brokenHead(i)` = the player's headlight i is smashed
   */
  update(level: number, cars: readonly LitCar[], player: LitCar | null, camLocal: THREE.Vector3, brokenHead?: (p: THREE.Vector3) => boolean) {
    const on = level > 0.05;
    this.setVisible(on);
    this.spot.intensity = 0;
    if (!on) return;
    const hp = this.head.geometry.getAttribute("position") as THREE.BufferAttribute;
    const tp = this.tail.geometry.getAttribute("position") as THREE.BufferAttribute;
    let nh = 0;
    let nt = 0;
    let nb = 0;
    const all = player ? [player, ...cars] : cars;
    for (const car of all) {
      const info = carLightInfo(car.tpl);
      if (!info) continue;
      const m = car.matrix;
      this._v.setFromMatrixPosition(m);
      const isPlayer = car === player;
      if (!isPlayer && this._v.distanceToSquared(camLocal) > 400 * 400) continue;
      let lit = 0;
      for (const h of info.head) {
        if (isPlayer && brokenHead?.(h)) continue;
        if (nh >= MAX_GLOWS) break;
        this._v.copy(h).applyMatrix4(m);
        hp.setXYZ(nh++, this._v.x, this._v.y, this._v.z);
        lit++;
      }
      for (const t of info.tail) {
        if (nt >= MAX_GLOWS) break;
        this._v.copy(t).applyMatrix4(m);
        tp.setXYZ(nt++, this._v.x, this._v.y, this._v.z);
      }
      if (lit && nb < MAX_BEAMS) {
        // beam on the road in front of the car, a little above it (the depth buffer is logarithmic:
        // no polygon offset), narrower with one lamp out
        const k = lit / info.head.length;
        this._off.makeScale(0.55 + 0.45 * k, 1, 1).setPosition(0, 0.07, info.front);
        this.beams.setMatrixAt(nb++, this._m.multiplyMatrices(m, this._off));
      }
      if (isPlayer && lit) {
        this.spot.position.copy(info.projector).applyMatrix4(m);
        this.spot.target.position.set(0, 0, info.front + 14).applyMatrix4(m);
        this.spot.intensity = 60 * level * (lit / info.head.length);
      }
    }
    hp.needsUpdate = true;
    tp.needsUpdate = true;
    this.head.geometry.setDrawRange(0, nh);
    this.tail.geometry.setDrawRange(0, nt);
    this.beams.count = nb;
    this.beams.instanceMatrix.needsUpdate = true;
    (this.head.material as THREE.PointsMaterial).opacity = level;
    (this.tail.material as THREE.PointsMaterial).opacity = level;
    (this.beams.material as THREE.MeshBasicMaterial).opacity = 0.55 * level;
  }

  private setVisible(on: boolean) {
    this.head.visible = this.tail.visible = this.beams.visible = on;
  }

  dispose() {
    this.group.removeFromParent();
  }
}
