// Gas station attendants (scene2 special type 25, pumpar01.4ds) and their hose ("pumpar hadice2.4ds", a
// skinned model with its own bones Bone00…, placed as the attendant's child). Stop the car next to a pump
// and the attendant fills it up: anims/pumpar.5ds on him and anims/pumpar hadice.5ds on the hose, the two
// clips are made for each other (574 / 573 frames). The rest of the time he stands and the hose hangs.
// Other skinned non-human models (none else in the game) are shown in their first animation pose.
import * as THREE from "three";
import { Character, loadClip, type CharacterClip } from "./characters.ts";
import type { LoadedMission } from "./mission.ts";

interface Pump {
  name: string;
  attendant: Character | null;
  hose: Character;
  /** idle seconds of the car next to it */
  waiting: number;
  /** playing the fill-up until this time (s) */
  busyUntil: number;
  /** done for this stop: the car has to leave first */
  served: boolean;
}

export class Pumps {
  private pumps: Pump[] = [];
  private others: Character[] = [];
  private man: CharacterClip | null = null;
  private hoseClip: CharacterClip | null = null;
  private idle: CharacterClip | null = null;
  private time = 0;
  /** fill-ups since the mission was loaded (status line) */
  served = 0;
  onServe: (() => void) | null = null;

  /** `people` / `characters`: the mission's characters as spawned by spawnScenePeople (same order) */
  async init(mission: LoadedMission, characters: Character[], parent: THREE.Object3D) {
    const [man, hoseClip, idle] = await Promise.all([loadClip("pumpar"), loadClip("pumpar hadice"), loadClip("stuj")]);
    this.man = man;
    this.hoseClip = hoseClip;
    this.idle = idle;
    for (const { tpl, placement } of mission.skinnedProps) {
      const ch = new Character(tpl);
      placement.matrix.decompose(ch.root.position, ch.root.quaternion, ch.root.scale);
      parent.add(ch.root);
      const owner = placement.parent?.trim().toLowerCase();
      const i = owner ? mission.people.findIndex((p) => p.placement.name.toLowerCase() === owner) : -1;
      if (/hadice/i.test(tpl.name) && hoseClip) {
        this.hold(ch, hoseClip);
        this.pumps.push({ name: placement.name, attendant: i >= 0 ? characters[i] ?? null : null, hose: ch, waiting: 0, busyUntil: 0, served: false });
      } else this.others.push(ch);
    }
  }

  get count() {
    return this.pumps.length;
  }

  /** first frame, standing still */
  private hold(ch: Character, clip: CharacterClip) {
    ch.playOnce(clip, 1, 0);
    const a = ch.mixer.clipAction(clip.clip);
    a.time = 0;
    a.paused = true;
    ch.update(0);
  }

  /** `car` = the player's car in mission space, null when not driving */
  update(dt: number, car: { pos: THREE.Vector3; speed: number } | null) {
    this.time += dt;
    for (const p of this.pumps) {
      if (p.busyUntil > 0) {
        if (this.time >= p.busyUntil) {
          // done: back to standing, the hose hangs again
          p.busyUntil = 0;
          if (p.attendant && this.idle) p.attendant.play(this.idle, 0);
          if (this.hoseClip) this.hold(p.hose, this.hoseClip);
        }
      } else if (car) {
        const d = p.hose.root.position.distanceTo(car.pos);
        if (d > 12) p.served = false;
        if (!p.served && d < 7 && Math.abs(car.speed) < 0.4) p.waiting += dt;
        else p.waiting = 0;
        if (p.waiting > 1.2 && this.man && this.hoseClip) {
          p.waiting = 0;
          p.served = true;
          p.attendant?.playOnce(this.man, 1, 0.3);
          p.hose.playOnce(this.hoseClip, 1, 0);
          p.busyUntil = this.time + this.man.clip.duration;
          this.served++;
          this.onServe?.();
        }
      }
      p.hose.update(dt);
    }
  }

  dispose() {
    for (const p of this.pumps) p.hose.dispose();
    for (const c of this.others) c.dispose();
    this.pumps = [];
    this.others = [];
  }
}
