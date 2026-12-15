// Mission scripts (the game's own scripting language) stored in scene2.bin special data (chunk 0xae24).
//   special type 5 ("script" objects – dummies, sounds, models): u8 flags, u8 active, u16 0, u8 0, u32 1, u8 0,
//     u32 length, text
//   special type 27 (characters / enemies): behaviour parameters first, then u8, u8, u32, u32 length, text
// The text is plain Windows-1250 / Latin-1 with CRLF lines. Instead of decoding every header, find the u32
// length that ends exactly at the end of the block (optionally followed by one 0 byte) and check that the
// text is printable.
import type { SceneObject } from "./scene2.ts";

const cache = new WeakMap<Uint8Array, string | null>();

export function extractScript(d: Uint8Array): string | null {
  if (cache.has(d)) return cache.get(d)!;
  let found: string | null = null;
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  for (let i = 0; i + 4 <= d.length && !found; i++) {
    const len = dv.getUint32(i, true);
    const rest = d.length - (i + 4) - len;
    if (len < 3 || (rest !== 0 && rest !== 1)) continue;
    const body = d.subarray(i + 4, i + 4 + len);
    let printable = 0;
    for (const c of body) if (c === 9 || c === 10 || c === 13 || c >= 32) printable++;
    if (printable / len < 0.98) continue;
    const text = new TextDecoder("windows-1250").decode(body).replace(/\0+$/, "");
    if (/[a-z]{3}/i.test(text)) found = text;
  }
  cache.set(d, found);
  return found;
}

export function scriptOf(o: SceneObject): string | null {
  return o.specialData ? extractScript(o.specialData) : null;
}

/** short descriptions of the most frequent commands (tooltips in the inspector) */
export const SCRIPT_HELP: Record<string, string> = {
  dim_flt: "deklarace číselných proměnných flt[0…n-1]",
  dim_act: "deklarace proměnných pro postavy / aktéry",
  dim_frm: "deklarace proměnných pro objekty (framy)",
  findactor: "najde aktéra (postavu, auto, detektor) podle jména a uloží ho do proměnné",
  findframe: "najde objekt (frame) podle jména a uloží ho do proměnné",
  label: "návěští pro skok",
  goto: "skok na návěští",
  gosub: "volání podprogramu (návrat přes return)",
  return: "návrat z podprogramu",
  if: "podmínka: if výraz, návěští když platí, návěští když ne (-1 = pokračuj)",
  iffltinrange: "skok, když je proměnná v rozsahu",
  let: "přiřazení do proměnné",
  rnd: "náhodné číslo",
  wait: "čekání v milisekundách",
  end: "konec skriptu",
  event: "obsluha události (use, hit, …)",
  setevent: "nastaví obsluhu události",
  commandblock: "blok příkazů provedený najednou",
  frm_seton: "zapne / vypne zobrazení objektu",
  frm_setpos: "přesune objekt",
  act_setstate: "aktivuje / deaktivuje aktéra",
  detector_inrange: "je hráč v dosahu detektoru?",
  detector_waitforuse: "čeká, až hráč použije detektor (klávesa akce)",
  console_addtext: "zobrazí text (číslo textu z tabulky textů)",
  human_talk: "postava mluví (číslo dialogu)",
  human_addweapon: "dá postavě zbraň",
  human_canaddweapon: "může postava dostat zbraň?",
  human_getproperty: "čte vlastnost postavy",
  human_setproperty: "nastaví vlastnost postavy",
  human_holster: "schová zbraň",
  human_looktoactor: "postava se dívá na aktéra",
  enemy_playanim: "nepřítel přehraje animaci",
  enemy_wait: "nepřítel čeká",
  enemy_talk: "nepřítel mluví",
  enemy_vidim: "vidí nepřítel hráče?",
  enemy_move: "nepřítel jde na místo",
  enemy_lookto: "nepřítel se otočí k cíli",
  enemy_action_runaway: "nepřítel uteče",
  freeride_scoreget: "čte skóre volné jízdy",
  freeride_scoreset: "nastaví skóre volné jízdy",
  freeride_scoreadd: "přičte skóre volné jízdy",
  freeride_scoreon: "zapne zobrazení skóre",
  player_lockcontrols: "zamkne / odemkne ovládání hráče",
  endofmission: "konec mise",
  change_mission: "přepne na jinou mapu / misi",
  setmissionnumber: "nastaví číslo mise",
  getmissionnumber: "čte číslo mise",
  autosavegame: "automatické uložení",
  autosavegamefull: "automatické uložení (úplné)",
  mission_objectives: "zobrazí úkol mise",
  mission_objectivesclear: "smaže úkoly mise",
  soundfade: "zesílí / ztlumí zvuk",
  stream_create: "otevře hudbu (sounds\\music\\…) do slotu",
  stream_play: "přehraje hudbu ve slotu",
  stream_stop: "zastaví hudbu",
  stream_fadevol: "plynule změní hlasitost hudby",
  setcompass: "nastaví cíl kompasu",
  getactorsdist: "vzdálenost dvou aktérů",
  getticktime: "aktuální čas (ms)",
  setcitytrafficvisible: "zapne / vypne provoz ve městě",
  policeitchforplayer: "policie si všímá hráče",
  car_muststeal: "auto se musí ukrást (zamčené)",
  car_forcestop: "zastaví auto",
  car_getspeed: "rychlost auta",
  car_repair: "opraví auto",
  camera_lock: "převezme kameru (cut-scéna)",
  camera_unlock: "vrátí kameru hráči",
  recloadfull: "načte nahranou cut-scénu",
  recwaitforend: "čeká na konec cut-scény",
  recunload: "uvolní cut-scénu",
  emitparticle: "vypustí částice (kouř, jiskry…)",
  garage_addcar: "přidá auto do garáže",
};

const KEYWORDS = new Set(["label", "goto", "gosub", "return", "if", "end", "event", "setevent", "commandblock"]);

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Script text → HTML with simple highlighting. Quoted names of existing scene2 objects become
 * `<a data-obj="…">` links (the inspector opens them).
 */
export function highlightScript(text: string, isObject: (name: string) => boolean): string {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = "";
    let i = 0;
    // leading indentation
    while (i < raw.length && (raw[i] === " " || raw[i] === "\t")) line += raw[i++];
    // command word
    const m = /^[A-Za-z_][\w]*/.exec(raw.slice(i));
    if (m && !raw.startsWith("//", i)) {
      const w = m[0].toLowerCase();
      const help = SCRIPT_HELP[w];
      line += `<span class="${KEYWORDS.has(w) ? "kw" : "cmd"}"${help ? ` title="${esc(help)}"` : ""}>${esc(m[0])}</span>`;
      i += m[0].length;
    }
    while (i < raw.length) {
      const c = raw[i];
      if (raw.startsWith("//", i)) {
        line += `<span class="com">${esc(raw.slice(i))}</span>`;
        break;
      }
      if (c === '"') {
        const j = raw.indexOf('"', i + 1);
        const s = j < 0 ? raw.slice(i) : raw.slice(i, j + 1);
        const inner = s.replace(/^"|"$/g, "");
        line += isObject(inner) ? `<a class="str" data-obj="${esc(inner)}" title="otevřít objekt">${esc(s)}</a>` : `<span class="str">${esc(s)}</span>`;
        i += s.length;
        continue;
      }
      const num = /^-?\d+(\.\d+)?/.exec(raw.slice(i));
      if (num && !/[\w\]]/.test(raw[i - 1] ?? "")) {
        line += `<span class="num">${num[0]}</span>`;
        i += num[0].length;
        continue;
      }
      line += esc(c);
      i++;
    }
    out.push(line);
  }
  return out.join("\n");
}
