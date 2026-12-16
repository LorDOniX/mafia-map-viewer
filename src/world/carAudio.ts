// Engine + car sounds of the drivable car, set up like the game (tables/vehicles.bin):
//   several looped engine layers cross-fade and change pitch with the rpm; "load" layers play on
//   throttle, "coast" layers off throttle, "reverse" layers when backing up; an idle loop at low rpm.
//   One-shots: engine on/off, gear change, crashes (light / medium / heavy), glass, horn (held).
import type { EngineLayer, VehicleDef } from "../formats/vehicles.ts";
import { fetchGameFile } from "./assets.ts";

const buffers = new Map<string, Promise<AudioBuffer | null>>();
function loadBuffer(ctx: BaseAudioContext, file: string): Promise<AudioBuffer | null> {
  let p = buffers.get(file);
  if (!p) {
    p = fetchGameFile(`sounds/${file}`)
      .then((data) => (data ? ctx.decodeAudioData(data) : null))
      .catch(() => null);
    buffers.set(file, p);
  }
  return p;
}

interface Loop {
  layer: EngineLayer | null;
  group: "load" | "coast" | "reverse" | "idle" | "slip";
  src: AudioBufferSourceNode | null;
  gain: GainNode;
}

export interface EngineState {
  /** 0–100 % of the rev range */
  rpm: number;
  /** 0 = off throttle … 1 = full throttle */
  load: number;
  reverse: boolean;
  /** 0–1 tyre squeal */
  slip: number;
}

/** stop() throws on a source that never started (buffer still loading) */
function stopSafe(src: AudioBufferSourceNode, when?: number) {
  try {
    src.stop(when);
  } catch {
    src.disconnect();
  }
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a || 1)));
  return t * t * (3 - 2 * t);
};

/** volume envelope of a layer at the given rpm */
function fade(l: EngineLayer, rpm: number): number {
  const [r0, r1] = l.range;
  const [f0, f1] = l.full;
  if (rpm < r0 || rpm > r1) return 0;
  if (rpm < f0) return smooth(r0, f0, rpm);
  if (rpm > f1) return 1 - smooth(f1, r1, rpm);
  return 1;
}
function pitch(l: EngineLayer, rpm: number): number {
  const t = Math.min(1, Math.max(0, (rpm - l.range[0]) / (l.range[1] - l.range[0] || 1)));
  return l.pitch[0] + (l.pitch[1] - l.pitch[0]) * t;
}

export class CarAudio {
  readonly output: GainNode;
  private readonly ctx: AudioContext;
  private readonly def: VehicleDef;
  private readonly loops: Loop[] = [];
  private horn: { src: AudioBufferSourceNode; gain: GainNode } | null = null;
  private running = false;
  private disposed = false;
  private lastCrash = 0;

  constructor(ctx: AudioContext, def: VehicleDef, destination: AudioNode) {
    this.ctx = ctx;
    this.def = def;
    this.output = ctx.createGain();
    this.output.gain.value = 0.55; // several layers play at once
    this.output.connect(destination);
    const s = def.sounds;
    const add = (layer: EngineLayer | null, group: Loop["group"]) => {
      const gain = ctx.createGain();
      gain.gain.value = 0;
      gain.connect(this.output);
      this.loops.push({ layer, group, src: null, gain });
    };
    for (const l of s.load) add(l, "load");
    for (const l of s.coast) add(l, "coast");
    for (const l of s.reverse) add(l, "reverse");
    if (s.idle) add({ file: s.idle, pitch: [1, 1.3], range: [0, 100], full: [0, 100], volume: s.idleVolume || 1, volumeOff: s.idleVolume || 1 }, "idle");
    if (s.slip) add({ file: s.slip, pitch: [0.9, 1.1], range: [0, 100], full: [0, 100], volume: 0.7, volumeOff: 0.7 }, "slip");
    // preload one-shots
    for (const f of [s.on, s.off, s.horn, ...s.gear, ...s.crashLight, ...s.crashMedium, ...s.crashHeavy, s.glass]) if (f) void loadBuffer(ctx, f);
  }

  /** start the engine loops (after the start sound) */
  async start() {
    if (this.running) return;
    this.running = true;
    const startLen = await this.play(this.def.sounds.on, 0.9);
    await Promise.all(
      this.loops.map(async (l) => {
        if (!l.layer) return;
        const buf = await loadBuffer(this.ctx, l.layer.file);
        if (!buf || this.disposed || !this.running || l.src) return;
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.loop = true;
        src.connect(l.gain);
        // different start offsets: identical files in several layers would otherwise phase
        src.start(this.ctx.currentTime + Math.min(startLen, 1.2) * 0.6, Math.random() * buf.duration);
        l.src = src;
      }),
    );
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    void this.play(this.def.sounds.off, 0.8);
    const t = this.ctx.currentTime;
    for (const l of this.loops) {
      l.gain.gain.setTargetAtTime(0, t, 0.08);
      const src = l.src;
      l.src = null;
      if (src) src.stop(t + 0.5);
    }
    this.setHorn(false);
  }

  get isRunning() {
    return this.running;
  }

  update(e: EngineState) {
    if (!this.running) return;
    const t = this.ctx.currentTime;
    const anyReverse = this.loops.some((l) => l.group === "reverse");
    for (const l of this.loops) {
      const L = l.layer!;
      let g = 0;
      let rate = 1;
      switch (l.group) {
        case "load":
          if (e.reverse && anyReverse) break;
          g = fade(L, e.rpm) * (L.volumeOff + (L.volume - L.volumeOff) * e.load);
          rate = pitch(L, e.rpm);
          break;
        case "coast":
          g = fade(L, e.rpm) * L.volume * (1 - e.load);
          rate = pitch(L, e.rpm);
          break;
        case "reverse":
          if (!e.reverse) break;
          g = fade(L, e.rpm) * (L.volumeOff + (L.volume - L.volumeOff) * e.load);
          rate = pitch(L, e.rpm);
          break;
        case "idle":
          g = L.volume * (1 - smooth(0, Math.max(5, this.def.sounds.idleFade || 30), e.rpm));
          rate = 1 + (e.rpm / 100) * 0.3;
          break;
        case "slip":
          g = L.volume * e.slip;
          rate = 0.95 + e.slip * 0.1;
          break;
      }
      l.gain.gain.setTargetAtTime(g, t, 0.04);
      l.src?.playbackRate.setTargetAtTime(Math.max(0.2, rate), t, 0.04);
    }
  }

  gearChange() {
    const g = this.def.sounds.gear;
    if (g.length) void this.play(g[Math.floor(Math.random() * g.length)], 0.5);
  }

  /** impact speed in m/s */
  crash(impact: number, glass: boolean) {
    const now = this.ctx.currentTime;
    if (now - this.lastCrash < 0.25) return;
    this.lastCrash = now;
    const s = this.def.sounds;
    const set = impact > 12 ? s.crashHeavy : impact > 6 ? s.crashMedium : s.crashLight;
    if (set.length) void this.play(set[Math.floor(Math.random() * set.length)], Math.min(1, 0.35 + impact / 15));
    if (glass && s.glass) void this.play(s.glass, 0.8);
  }

  setHorn(on: boolean) {
    if (!on) {
      if (this.horn) {
        const h = this.horn;
        this.horn = null;
        h.gain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.03);
        stopSafe(h.src, this.ctx.currentTime + 0.2);
      }
      return;
    }
    if (this.horn || !this.def.sounds.horn) return;
    const gain = this.ctx.createGain();
    gain.gain.value = 0.7;
    gain.connect(this.output);
    const src = this.ctx.createBufferSource();
    src.loop = true;
    src.connect(gain);
    this.horn = { src, gain };
    void loadBuffer(this.ctx, this.def.sounds.horn).then((buf) => {
      if (!buf || this.horn?.src !== src) return;
      src.buffer = buf;
      src.start();
    });
  }

  /** one-shot; resolves with its duration (0 when missing) */
  private async play(file: string, volume: number): Promise<number> {
    if (!file) return 0;
    const buf = await loadBuffer(this.ctx, file);
    if (!buf || this.disposed) return 0;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const g = this.ctx.createGain();
    g.gain.value = volume;
    src.connect(g).connect(this.output);
    src.start();
    return buf.duration;
  }

  dispose() {
    this.disposed = true;
    for (const l of this.loops) if (l.src) stopSafe(l.src);
    if (this.horn) stopSafe(this.horn.src);
    this.output.disconnect();
  }
}
