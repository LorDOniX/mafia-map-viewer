import * as THREE from "three";
import type { SceneRain } from "../formats/scene2.ts";
import type { LoadedMission } from "./mission.ts";

// Rain from scene2.bin chunk 0xaef0 (the mise09-* maps): streaks falling in a box around the camera.
// Every drop is one instanced quad; its position is computed on the GPU from a random seed and the time,
// wrapped into the box so the rain stays fixed in the world while the camera moves. Drops are depth
// tested, so roofs and walls in front of the camera hide them. Inside a "shelter" (scene.4ds dummies
// listed in chunk 0xaef1, e.g. sem_neprsi01 under a porch) the rain fades out.

/** used when rain is switched on in a mission that has none (values of mise09-mesto) */
export const DEFAULT_RAIN: SceneRain = {
  enabled: true,
  color: [40 / 255, 40 / 255, 40 / 255, 0.5],
  color2: [65 / 255, 65 / 255, 65 / 255, 0],
  radius: 25,
  length: 1.5,
  width: 0.06,
  speed: 25,
  height: 12,
  count: 500,
  direction: [0.2, -0.98, 0],
  raw: new Map(),
  shelters: [],
};

const MIN_DROPS = 4000; // the game's count looks sparse with our quads; never fewer than this

// the viewer uses a logarithmic depth buffer → the logdepth chunks are required, or every drop fails the depth test
const vertexShader = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_vertex>
uniform float uTime;
uniform vec3 uCam;
uniform vec3 uBox;
uniform vec3 uDir;
uniform float uSpeed;
uniform float uLength;
uniform float uWidth;
attribute vec3 seed;
attribute vec2 corner;
varying float vAlpha;
void main() {
  // world-fixed lattice moving along the fall direction, wrapped into the box around the camera
  vec3 p = seed * uBox + uDir * (uSpeed * uTime * (0.85 + 0.3 * fract(seed.x * 13.7)));
  p = uCam + mod(p - uCam + 0.5 * uBox, uBox) - 0.5 * uBox;
  vec3 tail = p - uDir * uLength;
  vec3 pos = mix(p, tail, corner.y);
  vec3 toCam = normalize(uCam - pos);
  vec3 side = normalize(cross(uDir, toCam)) * uWidth;
  pos += side * corner.x;
  // fade at the edge of the box and towards the tail
  float d = length((p - uCam).xz) / (0.5 * uBox.x);
  float h = abs(p.y - uCam.y) / (0.5 * uBox.y);
  vAlpha = (1.0 - smoothstep(0.6, 1.0, d)) * (1.0 - smoothstep(0.7, 1.0, h)) * (1.0 - corner.y * 0.85);
  gl_Position = projectionMatrix * viewMatrix * vec4(pos, 1.0);
  #include <logdepthbuf_vertex>
}`;

const fragmentShader = /* glsl */ `
#include <logdepthbuf_pars_fragment>
uniform vec3 uColor;
uniform float uOpacity;
varying float vAlpha;
void main() {
  #include <logdepthbuf_fragment>
  gl_FragColor = vec4(uColor, uOpacity * vAlpha);
}`;

interface Shelter {
  inverse: THREE.Matrix4;
  min: THREE.Vector3;
  max: THREE.Vector3;
}

export class Rain {
  readonly mesh: THREE.Mesh;
  readonly fromMission: boolean;
  private readonly material: THREE.ShaderMaterial;
  private readonly shelters: Shelter[] = [];
  private fade = 1;
  private readonly opacity: number;
  private time = 0;
  private readonly local = new THREE.Vector3();
  private readonly root: THREE.Object3D;

  constructor(mission: LoadedMission) {
    const def = mission.scene2.rain?.enabled ? mission.scene2.rain : DEFAULT_RAIN;
    this.fromMission = def !== DEFAULT_RAIN;
    this.root = mission.root;
    const count = Math.max(def.count, MIN_DROPS);
    const geo = new THREE.InstancedBufferGeometry();
    // quad: x = side (-1..1), y = 0 head … 1 tail
    geo.setAttribute("corner", new THREE.BufferAttribute(new Float32Array([-1, 0, 1, 0, 1, 1, -1, 1]), 2));
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(12), 3)); // unused, three needs it
    geo.setIndex([0, 1, 2, 0, 2, 3]);
    const seeds = new Float32Array(count * 3);
    for (let i = 0; i < seeds.length; i++) seeds[i] = Math.random();
    geo.setAttribute("seed", new THREE.InstancedBufferAttribute(seeds, 3));
    geo.instanceCount = count;
    // mission space is mirrored in Z → so is the wind direction
    const dir = new THREE.Vector3(def.direction[0], def.direction[1], -def.direction[2]).normalize();
    if (dir.y > -0.2) dir.set(0, -1, 0);
    const [r, g, b, a] = def.color;
    // the game's colour is a dark grey drawn additively; brighten it so the streaks read on screen
    const boost = 3.5;
    this.opacity = Math.max(0.6, a);
    this.material = new THREE.ShaderMaterial({
      vertexShader,
      fragmentShader,
      uniforms: {
        uTime: { value: 0 },
        uCam: { value: new THREE.Vector3() },
        uBox: { value: new THREE.Vector3(def.radius * 2, def.height * 2, def.radius * 2) },
        uDir: { value: dir },
        uSpeed: { value: def.speed },
        uLength: { value: def.length },
        uWidth: { value: Math.max(0.01, def.width / 2) },
        uColor: { value: new THREE.Color().setRGB(Math.min(1, r * boost), Math.min(1, g * boost), Math.min(1, b * boost), THREE.SRGBColorSpace) },
        uOpacity: { value: this.opacity },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide, // the quad's winding depends on the view direction
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.name = "déšť";
    this.mesh.renderOrder = 10;
    // shelters: scene.4ds dummies with a box
    const frames = mission.sceneModel?.raw.frames ?? [];
    for (const name of def.shelters) {
      const f = frames.find((fr) => fr.name.toLowerCase() === name.toLowerCase());
      const m = mission.sceneModel?.frameMatrices.get(f?.name ?? name);
      if (!f?.dummyBox || !m) continue;
      const [x0, y0, z0, x1, y1, z1] = f.dummyBox;
      this.shelters.push({
        inverse: m.clone().invert(),
        min: new THREE.Vector3(Math.min(x0, x1), Math.min(y0, y1), Math.min(z0, z1)),
        max: new THREE.Vector3(Math.max(x0, x1), Math.max(y0, y1), Math.max(z0, z1)),
      });
    }
  }

  get shelterCount() {
    return this.shelters.length;
  }

  update(dt: number, camera: THREE.Camera) {
    this.time += dt;
    const u = this.material.uniforms;
    u.uTime.value = this.time % 10000;
    u.uCam.value.copy(camera.position);
    // under a shelter → fade out
    this.local.copy(camera.position);
    this.root.worldToLocal(this.local);
    const p = new THREE.Vector3();
    const inside = this.shelters.some((s) => {
      p.copy(this.local).applyMatrix4(s.inverse);
      return p.x >= s.min.x - 0.5 && p.x <= s.max.x + 0.5 && p.y >= s.min.y - 0.5 && p.y <= s.max.y + 0.5 && p.z >= s.min.z - 0.5 && p.z <= s.max.z + 0.5;
    });
    this.fade += ((inside ? 0 : 1) - this.fade) * Math.min(1, dt * 4);
    this.mesh.visible = this.fade > 0.01;
    u.uOpacity.value = this.opacity * this.fade;
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
