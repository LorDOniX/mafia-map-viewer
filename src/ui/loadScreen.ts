// The game's loading screens: tables/load.def (AA.dta), 68-byte records:
//   char[32] mission, char[32] picture (maps/*.tga), u32 text id of the chapter title ("Prolog", "Uprchlík"…).
// Shown while a mission loads (over the 3D view, the panel stays usable); titles also label the mission list.
import { decodeTGA } from "../formats/tga.ts";
import { fetchGameFile } from "../world/assets.ts";

export interface MissionLoadInfo {
  picture: string;
  /** textdb id of the chapter title, 0 = none */
  title: number;
}

let defs: Promise<Map<string, MissionLoadInfo>> | null = null;
export function loadScreens(): Promise<Map<string, MissionLoadInfo>> {
  return (defs ??= fetchGameFile("tables/load.def").then((buf) => {
    const out = new Map<string, MissionLoadInfo>();
    if (!buf) return out;
    const b = new Uint8Array(buf);
    const v = new DataView(buf);
    const str = (o: number) => {
      let e = o;
      while (e < o + 32 && b[e]) e++;
      return String.fromCharCode(...b.subarray(o, e)).toLowerCase();
    };
    for (let o = 0; o + 68 <= b.length; o += 68) {
      const name = str(o);
      if (name) out.set(name, { picture: str(o + 32), title: v.getUint32(o + 64, true) });
    }
    return out;
  }));
}

export class LoadScreen {
  private readonly el: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly title: HTMLElement;
  private token = 0;

  constructor(el: HTMLElement) {
    this.el = el;
    this.canvas = el.querySelector("canvas")!;
    this.title = el.querySelector(".title")!;
  }

  /** picture + chapter title of the mission (nothing when the game has none for it) */
  async show(mission: string, texts: Map<number, string>) {
    const token = ++this.token;
    const info = (await loadScreens()).get(mission.toLowerCase());
    if (!info?.picture || token !== this.token) return;
    const buf = await fetchGameFile(`maps/${info.picture}`);
    if (!buf || token !== this.token) return;
    try {
      const img = decodeTGA(buf);
      this.canvas.width = img.width;
      this.canvas.height = img.height;
      const data = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
      this.canvas.getContext("2d")!.putImageData(data, 0, 0);
    } catch {
      return;
    }
    this.title.textContent = texts.get(info.title) ?? "";
    this.el.hidden = false;
  }

  hide() {
    this.token++;
    this.el.hidden = true;
  }
}
