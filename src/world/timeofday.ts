import * as THREE from "three";
import { fetchGameFile } from "./assets.ts";
import { parseScene2, ObjectType, LightType, type Scene2 } from "../formats/scene2.ts";
import type { LoadedMission } from "./mission.ts";

// Smooth time of day for any mission. The mission's own lights are one end point (day missions = noon,
// night missions = midnight); the other end comes from the day/night counterpart (freeride ↔ freeridenoc,
// read from its scene2.bin) or, when there is none, from the FREERIDE / FREERIDENOC values. In between
// the gamma-space light sums are interpolated by the sun height, with a warm tint at sunrise and sunset.
// Lightmaps are baked (unlit materials), so they are scaled by the change in brightness; the lit windows
// of the night city exist only in the night mission's lightmaps (main.ts can switch to it).

export interface LightProfile {
  ambient: number[];
  /** sum of the directional lights */
  directional: number[];
  fog: number[];
  fogNear: number;
  fogFar: number;
}

const DAY: LightProfile = { ambient: [0.47, 0.55, 0.7], directional: [1.61, 1.19, 0.72], fog: [0.33, 0.38, 0.4], fogNear: 0.3, fogFar: 1 };
const NIGHT: LightProfile = { ambient: [0.11, 0.13, 0.16], directional: [0.46, 0.48, 0.49], fog: [0.09, 0.11, 0.17], fogNear: 0.2, fogFar: 1 };
const DUSK: LightProfile = { ambient: [0.36, 0.33, 0.4], directional: [1.3, 0.62, 0.32], fog: [0.5, 0.36, 0.3], fogNear: 0.25, fogFar: 1 };

export function profileOf(scene2: Scene2): LightProfile | null {
  const ambient = [0, 0, 0];
  const directional = [0, 0, 0];
  let fog: number[] | null = null;
  let fogNear = 0.3;
  let fogFar = 1;
  let any = false;
  for (const o of scene2.objects) {
    if (o.type !== ObjectType.Light || !o.light || o.hidden) continue;
    const L = o.light;
    const global = !o.parent || o.parent.toLowerCase() === "primary sector";
    if (L.type === LightType.Ambient && global && o.name.toLowerCase() !== "backdrop") {
      for (let i = 0; i < 3; i++) ambient[i] += L.color[i] * L.power;
      any = true;
    } else if (L.type === LightType.Directional && global) {
      for (let i = 0; i < 3; i++) directional[i] += L.color[i] * L.power;
      any = true;
    } else if (L.type === LightType.Fog && !o.parent && !fog) {
      fog = [...L.color];
      fogNear = L.near / 100;
      fogFar = L.far / 100;
    }
  }
  if (!any) return null;
  return { ambient, directional, fog: fog ?? [0.62, 0.7, 0.78], fogNear, fogFar };
}

function nativeProfile(m: LoadedMission): LightProfile {
  const g = m.globalLight;
  const directional = [0, 0, 0];
  for (const d of g.directionals) for (let i = 0; i < 3; i++) directional[i] += d.color[i];
  const fog = m.fog ? (m.fog.color.getRGB(new THREE.Color(), THREE.SRGBColorSpace) as unknown as { r: number; g: number; b: number }) : null;
  return {
    ambient: [...g.ambient],
    directional,
    fog: fog ? [fog.r, fog.g, fog.b] : [0.62, 0.7, 0.78],
    fogNear: m.fog?.nearPct ?? 0.35,
    fogFar: m.fog?.farPct ?? 1,
  };
}

const mix = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * t);
const mixP = (a: LightProfile, b: LightProfile, t: number): LightProfile => ({
  ambient: mix(a.ambient, b.ambient, t),
  directional: mix(a.directional, b.directional, t),
  fog: mix(a.fog, b.fog, t),
  fogNear: a.fogNear + (b.fogNear - a.fogNear) * t,
  fogFar: a.fogFar + (b.fogFar - a.fogFar) * t,
});
const brightness = (p: LightProfile) => (p.ambient[0] + p.ambient[1] + p.ambient[2] + p.directional[0] + p.directional[1] + p.directional[2]) / 3;
const srgbToLinear = (c: number) => (c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4));
const lin = (c: number) => srgbToLinear(Math.min(1, Math.max(0, c)));

const SUNRISE = 4.5;
const SUNSET = 19.5;
/** sun height −1…1 for an hour 0…24 (summer: sunrise 4:30, sunset 19:30 → noon 12:00, midnight 0:00) */
export function sunHeight(hour: number): number {
  const h = ((hour % 24) + 24) % 24;
  if (h >= SUNRISE && h <= SUNSET) return Math.sin(((h - SUNRISE) / (SUNSET - SUNRISE)) * Math.PI);
  const night = 24 - (SUNSET - SUNRISE);
  const since = (h - SUNSET + 24) % 24;
  return -Math.sin((since / night) * Math.PI);
}

export interface TimeState {
  fogColor: THREE.Color;
  fogNear: number;
  fogFar: number;
  /** 0 night … 1 day */
  dayness: number;
  /** 0…1, how much lamps should shine */
  lamps: number;
}

export class TimeOfDay {
  readonly nativeIsDay: boolean;
  /** hour at which the mission looks exactly as stored */
  readonly nativeHour: number;
  readonly counterpartName: string | null;
  private day: LightProfile;
  private night: LightProfile;
  private readonly native: LightProfile;
  private readonly lightmapped: { m: THREE.MeshBasicMaterial; base: THREE.Color }[] = [];
  private readonly sky: { m: THREE.MeshBasicMaterial; base: THREE.Color }[] = [];
  private readonly glows: { m: THREE.Material; base: number }[] = [];
  private readonly mission: LoadedMission;

  constructor(mission: LoadedMission, counterpart: string | null) {
    this.mission = mission;
    this.native = nativeProfile(mission);
    this.nativeIsDay = mission.daylight >= 0.5;
    this.nativeHour = this.nativeIsDay ? (SUNRISE + SUNSET) / 2 : ((SUNSET + 24 + SUNRISE) / 2) % 24; // sun highest / lowest
    this.counterpartName = counterpart;
    this.day = this.nativeIsDay ? this.native : DAY;
    this.night = this.nativeIsDay ? NIGHT : this.native;
    const seen = new Set<THREE.Material>();
    const collect = (root: THREE.Object3D, out: TimeOfDay["sky"], pick: (m: THREE.MeshBasicMaterial) => boolean) =>
      root.traverse((o) => {
        const mats = (o as THREE.Mesh).material;
        if (!mats) return;
        for (const m of Array.isArray(mats) ? mats : [mats]) {
          const b = m as THREE.MeshBasicMaterial;
          if (seen.has(m) || !b.isMeshBasicMaterial || !pick(b)) continue;
          seen.add(m);
          out.push({ m: b, base: b.color.clone() });
        }
      });
    collect(mission.root, this.lightmapped, (m) => !!m.userData.lightmapped);
    collect(mission.layers.backdrop, this.sky, () => true);
    mission.layers.glows.traverse((o) => {
      const m = (o as THREE.Points).material as THREE.Material | undefined;
      if (m && !Array.isArray(m)) this.glows.push({ m, base: m.opacity });
    });
  }

  /** read the counterpart's lights (day ↔ night pair) as the other end point */
  async loadCounterpart(): Promise<void> {
    if (!this.counterpartName) return;
    const buf = await fetchGameFile(`missions/${this.counterpartName}/scene2.bin`);
    const p = buf ? profileOf(parseScene2(buf)) : null;
    if (!p) return;
    if (this.nativeIsDay) this.night = p;
    else this.day = p;
  }

  /** apply an hour; returns fog + lamp state for main */
  apply(hour: number): TimeState {
    const e = sunHeight(hour);
    const t = THREE.MathUtils.smoothstep(e, -0.15, 0.35);
    let p = mixP(this.night, this.day, t);
    const dusk = Math.exp(-((e / 0.2) ** 2)) * 0.75;
    if (dusk > 0.01) p = mixP(p, DUSK, dusk * Math.min(1, t * 2.5 + 0.2));
    // lights: like mission.ts (gamma sums → linear), every native directional scaled by the same ratio
    const g = this.mission.globalLight;
    const ambLin = p.ambient.map(lin);
    g.ambientLight.color.setRGB(ambLin[0], ambLin[1], ambLin[2]);
    const nativeDir = this.native.directional;
    for (const d of g.directionals) {
      const c = d.color.map((v, i) => (nativeDir[i] > 1e-4 ? (v * p.directional[i]) / nativeDir[i] : p.directional[i] / g.directionals.length));
      d.light.color.setRGB(...(c.map((v, i) => Math.max(0, lin(p.ambient[i] + v) - ambLin[i])) as [number, number, number]));
    }
    // baked lightmaps + sky box: scale by the change in brightness (gamma → linear)
    const ratio = THREE.MathUtils.clamp(brightness(p) / Math.max(0.05, brightness(this.native)), 0.05, 3);
    const k = Math.max(0.1, Math.pow(ratio, 2.2));
    for (const { m, base } of this.lightmapped) m.color.copy(base).multiplyScalar(k);
    const sk = Math.min(3, k);
    const blue = ratio < 1 ? 1 - ratio : 0;
    for (const { m, base } of this.sky) m.color.copy(base).multiply(new THREE.Color(sk * (1 - 0.15 * blue), sk * (1 - 0.05 * blue), sk * (1 + 0.15 * blue)));
    // lamp glows: night missions switch them off by day (day missions have them on natively)
    const lamps = THREE.MathUtils.clamp((0.65 - t) / 0.4, 0, 1);
    for (const { m, base } of this.glows) m.opacity = base * (this.nativeIsDay ? 1 : lamps);
    const fogColor = new THREE.Color().setRGB(p.fog[0], p.fog[1], p.fog[2], THREE.SRGBColorSpace);
    return { fogColor, fogNear: p.fogNear, fogFar: p.fogFar, dayness: t, lamps };
  }

  /** restore the stored colours (before the mission is thrown away or reloaded) */
  dispose() {
    for (const { m, base } of [...this.lightmapped, ...this.sky]) m.color.copy(base);
    for (const { m, base } of this.glows) m.opacity = base;
  }
}

export const formatHour = (h: number) => {
  const m = Math.round(((h % 24) + 24) % 24 * 60);
  return `${Math.floor(m / 60) % 24}:${String(m % 60).padStart(2, "0")}`;
};
