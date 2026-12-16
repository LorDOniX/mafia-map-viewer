// Small "scripts" for standing / sitting pedestrians: a person plays a queue of animation clips
// (each one or more times) and asks for the next steps when the queue runs dry.
//  * talking groups – 2–3 people facing each other; one gestures (gestikulace*), the others listen,
//    nod (pritakani*) or shake their heads (nepritakani*); the speaker changes
//  * bench sitters – the game's bench set "sez*": seznormal (sitting), seztoX → X loop → Xton back,
//    X = cteni (newspaper), leh (leaning back), poh01–03 (fidgeting); sezprekr → sezprloop → sezprnorm
//    (legs crossed)
//  * smokers – kurakloop
import type { Character, CharacterClip } from "./characters.ts";
import { loadClip } from "./characters.ts";

export const TALK_ANIMS = [...[1, 2, 3, 4, 5, 6, 7].map((i) => `gestikulace0${i}`), ...[1, 2, 3, 4, 5, 6, 7].map((i) => `gestikulacenew0${i}`)];
export const LISTEN_ANIMS = ["pritakani01", "pritakani02", "nepritakani01"];
const SIT_LOOPS: Record<string, [string, string, string]> = {
  cteni: ["seztocteni", "sezcteni", "sezcteniton"],
  leh: ["seztoleh", "sezlehl", "sezlehton"],
  poh01: ["seztopoh01", "sezpoh01l", "sezpoh01ton"],
  poh02: ["seztopoh02", "sezpoh02l", "sezpoh02ton"],
  poh03: ["seztopoh03", "sezpoh03l", "sezpoh03ton"],
  prekr: ["sezprekr", "sezprloop", "sezprnorm"],
};

export interface BehaviourClips {
  stand: CharacterClip[];
  talk: CharacterClip[];
  listen: CharacterClip[];
  smoke: CharacterClip | null;
  sit: CharacterClip | null;
  /** state → [to, loop, back] (only complete triples) */
  sitLoops: [CharacterClip, CharacterClip, CharacterClip][];
}

let loading: Promise<BehaviourClips> | null = null;
export function loadBehaviourClips(): Promise<BehaviourClips> {
  loading ??= (async () => {
    const all = async (names: string[]) => (await Promise.all(names.map(loadClip))).filter((c): c is CharacterClip => !!c);
    const [stand, talk, listen, smoke, sit] = await Promise.all([all(["stuj", "nuda01", "nuda02"]), all(TALK_ANIMS), all(LISTEN_ANIMS), loadClip("kurakloop"), loadClip("seznormal")]);
    const sitLoops: BehaviourClips["sitLoops"] = [];
    for (const names of Object.values(SIT_LOOPS)) {
      const c = await all(names);
      if (c.length === 3) sitLoops.push(c as [CharacterClip, CharacterClip, CharacterClip]);
    }
    return { stand, talk, listen, smoke, sit, sitLoops };
  })();
  return loading;
}

type Step = { clip: CharacterClip; seconds: number };

export class Performer {
  readonly ch: Character;
  private queue: Step[] = [];
  private left = 0;
  private readonly refill: (p: Performer) => Step[];

  constructor(ch: Character, refill: (p: Performer) => Step[], startPhase = 0) {
    this.ch = ch;
    this.refill = refill;
    this.left = -startPhase; // staggered start
  }

  update(dt: number) {
    this.left -= dt;
    if (this.left <= 0) {
      if (!this.queue.length) this.queue = this.refill(this);
      const s = this.queue.shift();
      if (s) {
        this.ch.play(s.clip, 0, 1);
        this.left = s.seconds;
      } else this.left = 1;
    }
    this.ch.update(dt);
  }
}

const once = (clip: CharacterClip, times = 1): Step => ({ clip, seconds: clip.clip.duration * times });

/** a group talking: members take turns gesturing; returns one refill function per member */
export function talkingGroup(size: number, clips: BehaviourClips, rand: () => number): ((p: Performer) => Step[])[] {
  const pick = <T,>(l: T[]) => l[Math.floor(rand() * l.length)];
  const state = { speaker: Math.floor(rand() * size), turns: 0 };
  return Array.from({ length: size }, (_, me) => () => {
    if (me === state.speaker && clips.talk.length) {
      state.turns++;
      if (state.turns >= 2 + Math.floor(rand() * 3)) {
        state.turns = 0;
        state.speaker = (state.speaker + 1 + Math.floor(rand() * (size - 1))) % size;
      }
      return [once(pick(clips.talk))];
    }
    if (clips.listen.length && rand() < 0.35) return [once(pick(clips.listen))];
    const stand = pick(clips.stand);
    return [{ clip: stand, seconds: 1.5 + rand() * 2.5 }];
  });
}

/** someone on a bench: sits, now and then reads a newspaper, leans back, crosses legs … */
export function benchSitter(clips: BehaviourClips, rand: () => number): (p: Performer) => Step[] {
  const sit = clips.sit!;
  return () => {
    if (!clips.sitLoops.length || rand() < 0.3) return [{ clip: sit, seconds: 3 + rand() * 5 }];
    const [to, loop, back] = clips.sitLoops[Math.floor(rand() * clips.sitLoops.length)];
    return [once(to), { clip: loop, seconds: Math.max(loop.clip.duration * 2, 5 + rand() * 8) }, once(back), { clip: sit, seconds: 2 + rand() * 3 }];
  };
}
