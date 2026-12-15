import * as THREE from "three";
import { soundZones, type Zone } from "./sounds.ts";
import type { LoadedMission } from "./mission.ts";

// Music (AB.dta → sounds/music/*.ogg, streamed with <audio>, ~3-6 MB per track).
//   * city missions: scene2 sound sectors named city_music_NN (+ "a" variants such as 01a) cover the
//     districts; the game plays sounds/music/city_music_NN.ogg inside them (01a → city_music_01.ogg).
//     FREERIDE uses 01–09, the countryside (FREEKRAJINA) 05, 10–13 and 15.
//   * other missions start their music from the script (stream_create n, "sounds\music\x.ogg");
//     "auto" plays the first of those.

const CHECK_EVERY = 0.5; // s
const FADE = 2.5; // s, cross-fade
const LEAVE_GRACE = 4; // s outside every zone before the music fades out (gaps between districts)

export interface MusicZone {
  name: string;
  file: string;
  zone: Zone;
}

interface Track {
  file: string;
  el: HTMLAudioElement;
  gain: GainNode;
  failed: boolean;
}

export class MissionMusic {
  readonly zones: MusicZone[] = [];
  readonly scriptTracks: string[];
  /** "" = automatic (zone / script), otherwise a fixed file name */
  private choice = "";
  private enabled = false;
  private volume = 0.5;
  private readonly tracks = new Map<string, Track>();
  private currentFile: string | null = null;
  private currentZone: MusicZone | null = null;
  private outsideSince = 0;
  private sinceCheck = CHECK_EVERY;
  private time = 0;
  private readonly pos = new THREE.Vector3();
  private readonly listener: THREE.AudioListener;
  /** set when the browser refused to play (no user gesture yet) */
  blocked = false;

  constructor(mission: LoadedMission, listener: THREE.AudioListener) {
    this.listener = listener;
    for (const [name, zone] of soundZones(mission)) {
      const m = /^city_music_(\d+)[a-z]?$/.exec(name);
      if (m) this.zones.push({ name, file: `city_music_${m[1]}.ogg`, zone });
    }
    this.zones.sort((a, b) => a.name.localeCompare(b.name));
    this.scriptTracks = mission.scriptMusic;
  }

  /** file that "auto" would choose right now */
  get playingFile(): string | null {
    return this.enabled ? this.currentFile : null;
  }
  get zoneName(): string | null {
    return this.currentZone?.name ?? null;
  }
  get hasAuto(): boolean {
    return this.zones.length > 0 || this.scriptTracks.length > 0;
  }

  setEnabled(on: boolean) {
    this.enabled = on;
    if (on) void this.listener.context.resume();
    this.sinceCheck = CHECK_EVERY;
    if (!on) this.switchTo(null);
  }

  setVolume(v: number) {
    this.volume = v;
    const t = this.currentFile ? this.tracks.get(this.currentFile) : null;
    if (t) t.gain.gain.setTargetAtTime(v, this.listener.context.currentTime, 0.05);
  }

  setChoice(file: string) {
    this.choice = file;
    this.sinceCheck = CHECK_EVERY;
  }

  /** call every frame (wall-clock time like MissionSounds) */
  update() {
    const now = performance.now() / 1000;
    this.sinceCheck += now - (this.time || now);
    this.time = now;
    if (!this.enabled || this.sinceCheck < CHECK_EVERY) return;
    this.sinceCheck = 0;
    const cur = this.currentFile ? this.tracks.get(this.currentFile) : null;
    if (this.blocked && cur && !cur.failed) this.play(cur); // retry after a user gesture
    this.switchTo(this.wanted());
  }

  private wanted(): string | null {
    if (this.choice) return this.choice;
    if (!this.zones.length) return this.scriptTracks[0] ?? null;
    const L = this.listener.getWorldPosition(this.pos);
    if (this.currentZone && this.currentZone.zone.contains(L)) {
      this.outsideSince = 0;
      return this.currentZone.file;
    }
    const inside = this.zones.find((z) => z.zone.contains(L));
    if (inside) {
      this.currentZone = inside;
      this.outsideSince = 0;
      return inside.file;
    }
    if (!this.outsideSince) this.outsideSince = this.time;
    if (this.currentZone && this.time - this.outsideSince < LEAVE_GRACE) return this.currentZone.file;
    this.currentZone = null;
    return null;
  }

  private switchTo(file: string | null) {
    if (file === this.currentFile) return;
    const ctx = this.listener.context;
    const old = this.currentFile ? this.tracks.get(this.currentFile) : null;
    if (old) {
      old.gain.gain.setTargetAtTime(0, ctx.currentTime, FADE / 4);
      const el = old.el;
      const f = old.file;
      setTimeout(() => {
        if (this.currentFile !== f) el.pause(); // keeps its position for the next visit
      }, FADE * 1000 + 200);
    }
    this.currentFile = file;
    if (!file) return;
    let t = this.tracks.get(file);
    if (!t) {
      const el = new Audio(`/game/sounds/music/${encodeURIComponent(file)}`);
      el.loop = true;
      el.preload = "auto";
      const gain = ctx.createGain();
      gain.gain.value = 0;
      ctx.createMediaElementSource(el).connect(gain).connect(ctx.destination);
      t = { file, el, gain, failed: false };
      const track = t;
      el.addEventListener("error", () => {
        track.failed = true;
        console.warn("hudba nenalezena:", file);
      });
      this.tracks.set(file, t);
    }
    if (t.failed) return;
    t.gain.gain.cancelScheduledValues(ctx.currentTime);
    t.gain.gain.setTargetAtTime(this.volume, ctx.currentTime, FADE / 4);
    this.play(t);
  }

  private play(t: Track) {
    if (!t.el.paused) return;
    t.el.play().then(
      () => (this.blocked = false),
      (e: DOMException) => {
        // NotAllowedError = autoplay policy (no click yet); anything else = file missing / undecodable
        if (e?.name === "NotAllowedError") this.blocked = true;
        else t.failed = true;
      },
    );
  }

  /** human readable state for the UI */
  status(): string {
    if (!this.enabled) return this.hasAuto ? "" : "(mise nemá hudbu)";
    const f = this.currentFile;
    const t = f ? this.tracks.get(f) : null;
    if (t?.failed) return `(${f} chybí – npm run data)`;
    if (this.blocked) return "(klikni do okna – prohlížeč čeká na interakci)";
    if (!f) return this.zones.length ? "(mimo hudební zóny)" : "(ticho)";
    const name = f.replace(/\.ogg$/, "");
    return this.currentZone && !this.choice ? `♪ ${name} – zóna ${this.currentZone.name}` : `♪ ${name}`;
  }

  dispose() {
    for (const t of this.tracks.values()) {
      t.el.pause();
      t.el.removeAttribute("src");
      t.el.load();
      t.gain.disconnect();
    }
    this.tracks.clear();
    this.currentFile = null;
  }
}
