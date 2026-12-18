import * as THREE from "three";
import { fetchGameFile, loadModel, type ModelTemplate } from "./assets.ts";
import { Character } from "./characters.ts";
import { parse6DS, type ShadowPiece } from "../formats/shadow6ds.ts";
import { parseCarCyclopedia } from "../formats/vehicles.ts";

/**
 * Dynamic shadows of cars and people like the game draws them: the game's shadow volumes (models/*.6ds) – one piece
 * on the car's BODY frame, one piece per bone for people – flattened onto the ground plane along the sun.
 * The stencil buffer lets every pixel darken once, so overlapping pieces do not add up.
 */

const shared = { shadowDir: { value: new THREE.Vector3(0.3, -1, 0.2).normalize() } };

function shadowMaterial(): THREE.MeshBasicMaterial {
  const m = new THREE.MeshBasicMaterial({
    color: 0x000000,
    transparent: true,
    opacity: 0.4,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: false,
    stencilWrite: true,
    stencilRef: 1,
    stencilFunc: THREE.NotEqualStencilFunc,
    stencilZPass: THREE.ReplaceStencilOp,
  });
  m.onBeforeCompile = (s) => {
    s.uniforms.shadowDir = shared.shadowDir;
    s.vertexShader = "uniform vec3 shadowDir;\n" + s.vertexShader.replace(
      "#include <project_vertex>",
      /* glsl */ `
      mat4 toWorld = modelMatrix;
      #ifdef USE_INSTANCING
      toWorld = modelMatrix * instanceMatrix;
      #endif
      vec4 wp = toWorld * vec4(transformed, 1.0);
      // ground = the object's origin (car wheels, feet); everything above it falls along the sun onto it
      float plane = toWorld[3].y + 0.05;
      float h = max(wp.y - plane, 0.0);
      wp.xyz += shadowDir * (h / -shadowDir.y);
      wp.y = plane;
      vec4 mvPosition = viewMatrix * wp;
      gl_Position = projectionMatrix * mvPosition;`,
    );
  };
  m.customProgramCacheKey = () => "planar-shadow";
  return m;
}

const files = new Map<string, Promise<ShadowPiece[]>>();
function shadowFile(name: string): Promise<ShadowPiece[]> {
  let p = files.get(name);
  if (!p) files.set(name, (p = fetchGameFile(`models/${name}`).then((b) => (b ? parse6DS(b) : []))));
  return p;
}

let cyclopedia: Promise<Map<string, { shadow: string }>> | null = null;
const carBase = (model: string) => model.replace(/^.*[\\/]/, "").replace(/00\.4ds$/i, "").replace(/\.4ds$/i, "").toLowerCase();

/** car shadow in the car's model space (the piece hangs on BODY) */
async function carGeometry(tpl: ModelTemplate): Promise<THREE.BufferGeometry | null> {
  cyclopedia ??= fetchGameFile("tables/carcyclopedia.def").then((b) => (b ? parseCarCyclopedia(b) : new Map()));
  const file = (await cyclopedia).get(carBase(tpl.name))?.shadow ?? "car_shadow.6ds";
  const pieces = await shadowFile(file);
  if (!pieces.length) return null;
  const pos: number[] = [];
  const idx: number[] = [];
  const v = new THREE.Vector3();
  for (const p of pieces) {
    const frame = [...tpl.frameMatrices].find(([n]) => n.toLowerCase() === p.name.toLowerCase())?.[1] ?? new THREE.Matrix4();
    const base = pos.length / 3;
    for (let i = 0; i < p.positions.length; i += 3) {
      v.fromArray(p.positions, i).applyMatrix4(frame);
      pos.push(v.x, v.y, v.z);
    }
    for (const i of p.indices) idx.push(base + i);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

const FEMALE = /zena|zeny|girl|sara|lady|woman|kurva|holka|baba|vdova|sestra|matka|madam|servirka|uklizecka|prodavacka/i;

/** person shadow: every piece bound to its bone of the character's skeleton */
async function characterMesh(ch: Character, material: THREE.Material): Promise<THREE.SkinnedMesh | null> {
  const pieces = await shadowFile(FEMALE.test(ch.tpl.name) ? "shadowgirl.6ds" : "shadowman.6ds");
  const sk = ch.skeleton;
  const byName = new Map(sk.bones.map((b, i) => [b.name.toLowerCase(), i]));
  const pos: number[] = [];
  const idx: number[] = [];
  const si: number[] = [];
  const sw: number[] = [];
  const v = new THREE.Vector3();
  const bind = new THREE.Matrix4();
  for (const p of pieces) {
    const bi = byName.get(THREE.PropertyBinding.sanitizeNodeName(p.name.toLowerCase()));
    if (bi === undefined) continue;
    bind.copy(sk.boneInverses[bi]).invert(); // bone space → bind (mesh) space
    const base = pos.length / 3;
    for (let i = 0; i < p.positions.length; i += 3) {
      v.fromArray(p.positions, i).applyMatrix4(bind);
      pos.push(v.x, v.y, v.z);
      si.push(bi, 0, 0, 0);
      sw.push(1, 0, 0, 0);
    }
    for (const i of p.indices) idx.push(base + i);
  }
  if (!pos.length) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(si, 4));
  g.setAttribute("skinWeight", new THREE.Float32BufferAttribute(sw, 4));
  g.setIndex(idx);
  const m = new THREE.SkinnedMesh(g, material);
  m.bind(sk, new THREE.Matrix4());
  m.frustumCulled = false;
  m.renderOrder = 1;
  m.name = "shadow";
  return m;
}

interface CarBucket {
  mesh: THREE.InstancedMesh | null;
  loading: boolean;
}

export class Shadows {
  readonly group = new THREE.Group();
  enabled = false;
  private readonly material = shadowMaterial();
  private readonly cars = new Map<string, CarBucket>();
  private readonly people = new WeakMap<Character, THREE.SkinnedMesh | "loading" | null>();
  private staticCars: { tpl: ModelTemplate; matrix: THREE.Matrix4 }[] = [];

  constructor(root: THREE.Object3D) {
    this.group.name = "shadows";
    root.add(this.group);
  }

  /** parked cars placed in the mission (model files "<name>00.4ds") */
  get parkedCars(): readonly { tpl: ModelTemplate; matrix: THREE.Matrix4 }[] {
    return this.staticCars;
  }

  /** parked cars placed in the mission (model files "<name>00.4ds") */
  async setStaticCars(list: { model: string; matrix: THREE.Matrix4 }[]) {
    const out: { tpl: ModelTemplate; matrix: THREE.Matrix4 }[] = [];
    await Promise.all(
      list.map(async (c) => {
        const tpl = await loadModel(c.model);
        if (tpl) out.push({ tpl, matrix: c.matrix });
      }),
    );
    this.staticCars = out;
  }

  /**
   * `sun`: direction the light travels (world space), `strength` 0…1 (0 = night / no sun);
   * `cars`: mission-space matrices of the car roots
   */
  update(sun: THREE.Vector3 | null, strength: number, cars: readonly { tpl: ModelTemplate; matrix: THREE.Matrix4 }[]) {
    const on = this.enabled && !!sun && strength > 0.02;
    this.group.visible = on;
    this.material.visible = on; // also hides the shadows hanging under the characters
    if (!on) return;
    const d = shared.shadowDir.value.copy(sun!).normalize();
    // a very low sun would stretch the shadows across the whole street
    if (d.y > -0.35) {
      d.y = -0.35;
      d.normalize();
    }
    this.material.opacity = 0.45 * Math.min(1, strength);

    const byModel = new Map<string, { tpl: ModelTemplate; list: THREE.Matrix4[] }>();
    for (const c of [...this.staticCars, ...cars]) {
      let e = byModel.get(c.tpl.name);
      if (!e) byModel.set(c.tpl.name, (e = { tpl: c.tpl, list: [] }));
      e.list.push(c.matrix);
    }
    for (const [name, b] of this.cars) if (b.mesh && !byModel.has(name)) b.mesh.count = 0;
    for (const [name, { tpl, list }] of byModel) {
      let b = this.cars.get(name);
      if (!b) {
        this.cars.set(name, (b = { mesh: null, loading: true }));
        const bucket = b;
        void carGeometry(tpl).then((g) => {
          bucket.loading = false;
          if (!g) return;
          bucket.mesh = new THREE.InstancedMesh(g, this.material, 16);
          bucket.mesh.frustumCulled = false;
          bucket.mesh.renderOrder = 1;
          bucket.mesh.count = 0;
          this.group.add(bucket.mesh);
        });
      }
      if (!b.mesh) continue;
      if (b.mesh.instanceMatrix.count < list.length) {
        // grow
        const g = b.mesh.geometry;
        b.mesh.removeFromParent();
        b.mesh.dispose();
        b.mesh = new THREE.InstancedMesh(g, this.material, Math.max(list.length, b.mesh.instanceMatrix.count * 2));
        b.mesh.frustumCulled = false;
        b.mesh.renderOrder = 1;
        this.group.add(b.mesh);
      }
      list.forEach((m, i) => b!.mesh!.setMatrixAt(i, m));
      b.mesh.count = list.length;
      b.mesh.instanceMatrix.needsUpdate = true;
    }

    // people: a skinned shadow under every character (it follows the character's visibility by itself)
    for (const ch of Character.all) {
      if (this.people.has(ch)) continue;
      const old = ch.root.getObjectByName("shadow");
      if (old) old.removeFromParent(); // from the previous mission's shadows
      this.people.set(ch, "loading");
      void characterMesh(ch, this.material).then((m) => {
        this.people.set(ch, m);
        if (!m) return;
        ch.root.add(m);
      });
    }
  }

  dispose() {
    this.group.removeFromParent();
    this.material.visible = false;
  }
}
