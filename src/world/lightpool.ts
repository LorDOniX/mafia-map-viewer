import * as THREE from "three";
import type { LocalLight } from "./mission.ts";

/**
 * The night city has ~1000 point lights – far too many for forward rendering. The pool keeps a
 * fixed number of three.js lights and assigns them to the lamps nearest to the camera.
 */
export class LightPool {
  readonly group = new THREE.Group();
  private readonly points: THREE.PointLight[] = [];
  private readonly spots: THREE.SpotLight[] = [];
  private lights: LocalLight[] = [];
  private timer = 0;
  intensity = 1;

  constructor(size = 16) {
    this.group.name = "light pool";
    for (let i = 0; i < size; i++) {
      const p = new THREE.PointLight(0xffffff, 0, 10, 1.2);
      this.points.push(p);
      this.group.add(p);
    }
    for (let i = 0; i < 4; i++) {
      const s = new THREE.SpotLight(0xffffff, 0, 20, Math.PI / 4, 0.4, 1.2);
      this.spots.push(s);
      this.group.add(s, s.target);
    }
  }

  setLights(lights: LocalLight[]) {
    this.lights = lights;
    this.timer = Infinity;
  }

  get count() {
    return this.lights.length;
  }

  /** `camLocal` = camera in mission space; the pool group lives under the mirrored mission root */
  update(camLocal: THREE.Vector3, dt: number) {
    this.timer += dt;
    if (this.timer < 0.25) return;
    this.timer = 0;
    const ranked = this.lights
      .map((l) => ({ l, d: Math.max(0, l.position.distanceTo(camLocal) - l.far) }))
      .filter((x) => x.d < 150)
      .sort((a, b) => a.d - b.d);
    let pi = 0;
    let si = 0;
    for (const { l } of ranked) {
      if (l.type === 2 && si < this.spots.length) {
        const s = this.spots[si++];
        s.position.copy(l.position);
        s.target.position.copy(l.position).add(l.direction);
        s.color.copy(l.color);
        s.intensity = l.power * 40 * this.intensity;
        s.distance = l.far * 1.5;
        s.angle = Math.min(Math.max(l.angle, 0.2), 1.4);
      } else if (pi < this.points.length) {
        const p = this.points[pi++];
        p.position.copy(l.position);
        p.color.copy(l.color);
        p.intensity = l.power * 25 * this.intensity;
        p.distance = l.far * 1.5;
      }
    }
    // keep unused lights at zero intensity (changing visibility would force shader recompiles)
    for (; pi < this.points.length; pi++) this.points[pi].intensity = 0;
    for (; si < this.spots.length; si++) this.spots[si].intensity = 0;
  }
}
