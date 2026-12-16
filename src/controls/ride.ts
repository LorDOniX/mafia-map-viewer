// Riding a tram or the elevated train as a passenger: the camera sits in (or follows) one of the
// Transit vehicles, the mouse looks around relative to the direction of travel.
// Sounds (A0, not referenced by any table – the engine uses them for trams): tram1 = rolling loop,
// tram2.x = bell (tonal, decaying), tram3.x = brake / door air (noise).
import * as THREE from "three";
import type { Transit, TransitVehicle } from "../world/transit.ts";
import type { FlyControls } from "./fly.ts";

export const SEATS = ["vpředu", "u okna", "vzadu", "zvenku"] as const;
/** seat names: the tram has a driver's end, the elevated cars open end platforms */
export function seatName(seat: number, kind: number): string {
  if (seat === 0) return kind === 1 ? "na přední plošině" : "vpředu u řidiče";
  if (seat === 2) return kind === 1 ? "na zadní plošině" : "vzadu u okna";
  return SEATS[seat] ?? "";
}

export interface RideSounds {
  ctx: AudioContext;
  destination: AudioNode;
  roll?: AudioBuffer;
  bell?: AudioBuffer;
  brake?: AudioBuffer;
}

const _p = new THREE.Vector3();

export class Ride {
  seat = 0;
  private base = 0;
  private wasStopped = false;
  private rollSrc: AudioBufferSourceNode | null = null;
  private rollGain: GainNode | null = null;
  index: number;
  private readonly transit: Transit;
  private readonly controls: FlyControls;
  private readonly sounds: RideSounds | null;

  constructor(transit: Transit, index: number, controls: FlyControls, sounds: RideSounds | null) {
    this.transit = transit;
    this.index = index;
    this.controls = controls;
    this.sounds = sounds;
    this.enter();
    const s = sounds;
    if (s?.roll) {
      this.rollGain = s.ctx.createGain();
      this.rollGain.gain.value = 0;
      this.rollGain.connect(s.destination);
      this.rollSrc = s.ctx.createBufferSource();
      this.rollSrc.buffer = s.roll;
      this.rollSrc.loop = true;
      this.rollSrc.connect(this.rollGain);
      this.rollSrc.start(0, Math.random() * s.roll.duration);
    }
  }

  get vehicle(): TransitVehicle | null {
    return this.transit.vehicle(this.index);
  }

  /** look forward again (new vehicle / seat) */
  private enter() {
    const v = this.vehicle;
    if (!v) return;
    this.base = -v.yaw;
    const back = this.seat === 2;
    this.controls.setAngles(this.base + (back ? Math.PI : 0), this.seat === 3 ? -0.25 : -0.04);
    this.wasStopped = v.speed < 0.3;
  }

  nextSeat() {
    this.seat = (this.seat + 1) % SEATS.length;
    this.enter();
  }

  switchTo(index: number) {
    this.index = index;
    this.enter();
  }

  /** seat in model space (model +z = forward unless the model is placed flipped) */
  private seatLocal(v: TransitVehicle, out: THREE.Vector3): THREE.Vector3 {
    const b = v.box;
    const fwd = v.flip ? -1 : 1;
    const front = v.flip ? b.min.z : b.max.z;
    const rear = v.flip ? b.max.z : b.min.z;
    const floor = b.min.y + 0.9;
    const eye = Math.min(floor + 1.2 + (v.kind === 1 ? 0 : 0.4), b.max.y - 0.4);
    const end = v.kind === 1 ? 0.7 : 1.3; // elevated: open end platform, tram: behind the end window
    const cx = (b.min.x + b.max.x) / 2;
    const half = (b.max.x - b.min.x) / 2;
    switch (this.seat) {
      case 0:
        return out.set(cx, eye, front - fwd * end);
      case 1:
        return out.set(cx + half * 0.55, eye - 0.4, (front + rear) / 2);
      case 2:
        return out.set(cx, eye, rear + fwd * end);
      default:
        return out.set(cx, b.max.y + 3.5, rear - fwd * 11);
    }
  }

  /** after Transit.update: place the camera and keep the mouse look relative to the vehicle */
  update(camera: THREE.PerspectiveCamera, dt: number) {
    const v = this.vehicle;
    if (!v) return;
    const { yaw, pitch } = this.controls.angles;
    const rel = yaw - this.base;
    this.base = -v.yaw;
    this.controls.setAngles(this.base + rel, pitch);
    this.seatLocal(v, _p).applyMatrix4(v.matrix);
    camera.position.copy(this.transit.group.localToWorld(_p));

    const s = this.sounds;
    if (!s) return;
    const sp = v.speed;
    if (this.rollSrc && this.rollGain) {
      const k = THREE.MathUtils.clamp(sp / Math.max(5, v.maxSpeed), 0, 1);
      const inside = this.seat !== 3 ? 1 : 0.6;
      this.rollGain.gain.setTargetAtTime(k > 0.02 ? inside * (0.25 + 0.75 * k) : 0, s.ctx.currentTime, 0.15);
      this.rollSrc.playbackRate.setTargetAtTime((v.kind === 1 ? 0.8 : 0.7) + 0.45 * k, s.ctx.currentTime, 0.2);
    }
    const stopped = sp < 0.3;
    if (stopped && !this.wasStopped) this.play(s.brake, 0.7);
    if (!stopped && this.wasStopped && dt > 0) this.play(s.bell, 0.8);
    this.wasStopped = stopped;
  }

  private play(buf: AudioBuffer | undefined, volume: number) {
    const s = this.sounds;
    if (!s || !buf) return;
    const src = s.ctx.createBufferSource();
    src.buffer = buf;
    const g = s.ctx.createGain();
    g.gain.value = volume;
    src.connect(g).connect(s.destination);
    src.start();
  }

  /** a spot beside the vehicle to get off (world space) */
  exitPoint(out: THREE.Vector3): THREE.Vector3 {
    const v = this.vehicle;
    if (!v) return out;
    const b = v.box;
    _p.set(b.max.x + 1.5, b.min.y + 1.7, (b.min.z + b.max.z) / 2).applyMatrix4(v.matrix);
    return out.copy(this.transit.group.localToWorld(_p));
  }

  dispose() {
    try {
      this.rollSrc?.stop();
    } catch {
      /* never started */
    }
    this.rollSrc?.disconnect();
    this.rollGain?.disconnect();
  }
}
