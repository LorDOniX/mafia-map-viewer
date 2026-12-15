# Lost Heaven viewer – prohlížečka map Mafia 1 v prohlížeči

three.js + Vite + TypeScript. Čte **přímo původní herní formáty** (`.4ds`, `scene2.bin`, `cache.bin`, `check.bin`, `road.bin`, `tree.klz`, `.bmp`) – žádná konverze není potřeba.

Dvě stránky:
- `http://localhost:5173/` – mapa mise (`#freeride`, `#mise08-mesto`, …)
- `http://localhost:5173/models.html` – prohlížečka jednotlivých modelů (`models.html#tommy`) s exportem do `.glb`

## Spuštění

Potřebuješ Node.js **22.18+** (kvůli spouštění `.ts` skriptů bez kompilace).

```bash
cd viewer
npm install
npm run data        # jednorázově připraví data (viz níže); přerušitelné, při dalším spuštění pokračuje
npm run dev         # otevře http://localhost:5173/#freeride
```

### Příprava dat (`npm run data`, `tools/prepare.ts`)

Ze vstupních dat hry nachystá složku `../viewer-data`, ze které pak prohlížečka čte (nic jiného nepotřebuje):

1. rozbalí potřebné DTA archivy (A1 mise, A2 modely, A4 animace postav, A6 textury, z A0 jen zvuky použité v misích, z AB hudbu, a8 oficiální patch navrch) do `../extracted`
2. sloučí je s volnými soubory hry (`maps/`, `models/`, `missions/` v herní složce mají přednost, stejně jako ve hře – fungují tak i mody); jména malými písmeny, soubory jako hardlinky (nezabírají místo navíc)
3. upeče textury pro GPU: BMP → BC1/DXT1 s mipmapami (`.btx`, `.ck.btx` pro průhlednou barvu)
4. zkontroluje závislosti všech misí a zapíše `manifest.json` a `report.txt` (co kde chybí)

```
viewer-data/
  manifest.json, report.txt
  missions/<mise>/scene2.bin, cache.bin, scene.4ds, check.bin, road.bin, tree.klz
  models/*.4ds
  maps/*.bmp + *.btx / *.ck.btx
```

Každý krok přeskakuje hotovou práci; po změně herních souborů nebo modů stačí spustit znovu. `-- --seconds 150` omezí dobu běhu. Jakmile `viewer-data/manifest.json` existuje, dev server čte jen odtud (po přípravě dat restartuj `npm run dev`); bez něj čte postaru z herní složky a `extracted/`.

Herní složka se hledá o úroveň výš (`..`), archivy v `..` nebo `../data`. Jinde: `MAFIA_DIR="D:\Hry\Mafia" npm run dev`.

Načítání: prohlížeč smí mít jen ~6 souběžných spojení, takže tisíce malých souborů čekaly ve frontě. Klient proto požadavky sdružuje do dávek (`POST /game-api/bundle`, až 300 souborů v jedné odpovědi). Časy jednotlivých fází ukazuje panel „Měření načítání“.

Dev server servíruje herní soubory na `/game/...` (case-insensitive), nejdřív z volných složek hry (`maps/`, `models/`, `missions/` – stejně jako je upřednostňuje hra, takže fungují i mody), pak z `extracted/`.

## Ovládání

Držet myš = rozhlížení · WASD = pohyb · Q/E = dolů/nahoru · Shift = rychle · Ctrl = pomalu · L nebo checkbox = zámek myši (pohyb myši otáčí kamerou, Esc uvolní) · kolečko = základní rychlost.
Misi lze zvolit vlevo nahoře nebo v URL (`#mise08-mesto`). V konzoli je k dispozici `viewer` (scene, camera, mission).

**Chůze:** tlačítko „Chodit po mapě“ nebo F – spadneš z místa kamery na zem a chodíš (WASD, Shift běh, mezerník skok, myš rozhlížení). Kolize jsou herní data z `tree.klz` (zem, zdi, boxy budov, sloupy), takže nejde projít zdí ani propadnout pod zem; F vrátí létání.

**Auto:** tlačítko „Řídit auto“ nebo V – auto (vybrané z provozu mise) se objeví před tebou, nebo na zemi pod kamerou. W plyn, S brzda a couvání, A/D zatáčení, mezerník ruční brzda, R zpět na kola; kamera jede za autem, myší se dá rozhlédnout. V vystoupí, auto zůstane stát a do 10 m se do něj dá znovu nastoupit.

Klik (nebo I při zamčené myši) = info o objektu (model, pozice, LOD, materiál; tlačítka Přiletět / Najít stejné / Otevřít model) · M = velká minimapa, klik do ní = teleport · Esc = zavřít.

Panel vlevo:
- **Vrstvy** – scene.4ds / scene2 / cache, mlha, záře lamp, světla lamp (16 nejbližších), drátový model; slider **Detail (LOD)**
- **Skrytá data** – AI cesty (check.bin), křižovatky (road.bin), kolize (tree.klz), sektory, značky světel/zvuků/kamer/skriptů
- **Život ve městě** – rozmístí chodce a auta z nastavení mise (speciální objekty „people“ a „cars“ ve scene2.bin) na cesty z check.bin kolem kamery. Je to statický snímek (postavy stojí v T-póze), ne simulace.
- **Porovnání misí** – porovná otevřenou misi s jinou: zelené = objekty jen v této misi, červené = jen v druhé, žluté = posunuté/jiný model. Porovnává scene2.bin a cache.bin, scene.4ds ne. „Zobrazit jen rozdíly“ skryje nezměněné objekty.
- **Hledání** – podle názvu/modelu a kategorie, „zobrazit jen nalezené“.

Prohlížečka modelů: seznam všech `.4ds` s filtrem (`civil`, `*00` = auta), ↑/↓ přepíná, výběr LOD, drátový model, náhledy textur, strom framů. **Export .glb** stáhne model i s texturami – jen pro vlastní použití (Blender apod.), herní data se nesmí šířit.

## Struktura

| soubor | co dělá |
| --- | --- |
| `tools/dta.ts` | čtení/rozbalení šifrovaných `.dta` archivů (XOR klíče + LZSS) |
| `tools/extract-all.ts` | `npm run extract` – jen rozbalení DTA (součást `npm run data`) |
| `tools/mission-deps.ts` | vypíše soubory, které mise potřebuje, a co chybí |
| `src/formats/fourds.ts` | parser modelů `.4ds` (v29) – materiály, framy, LOD, instance |
| `src/formats/scene2.ts` | `scene2.bin` (objekty, světla, hierarchie) a `cache.bin` (statické budovy) |
| `src/formats/bmp.ts` | dekodér BMP vč. color-key průhlednosti |
| `src/world/assets.ts` | cache textur/modelů → three.js geometrie a materiály, animované textury |
| `tools/prepare.ts` | `npm run data`: příprava `viewer-data` (rozbalení, sloučení, pečení textur, kontrola) |
| `src/formats/btx.ts` | BC1 enkodér s mipmapami (`.btx`), bez závislostí |
| `src/world/perf.ts` | měření načítání |
| `src/formats/navigation.ts` | `check.bin` (AI cesty), `road.bin` (křižovatky), `tree.klz` (kolize) |
| `src/world/mission.ts` | sestavení mise: scene.4ds + scene2 + cache, instancing, LOD, obloha, světla, mlha |
| `src/world/batches.ts`, `merge.ts` | instancované dávky po LOD, slučování statických objektů do 1km buněk (méně draw callů) |
| `src/world/lightpool.ts` | 16 bodových + 4 kuželová světla přidělovaná nejbližším lampám |
| `src/world/collision.ts`, `src/controls/walk.ts` | kolizní svět z tree.klz (mřížka 4 m) a chůze s gravitací |
| `src/world/debugLayers.ts` | vrstvy „Skrytá data“ |
| `src/world/ambient.ts` | chodci a provoz z nastavení mise |
| `src/world/compare.ts` | porovnání dvou misí |
| `src/world/exportGltf.ts` | export do `.glb` |
| `src/ui/*.ts` | inspektor objektu, minimapa, hledání |
| `models.html`, `src/models.ts` | prohlížečka modelů |

Souřadnice: Mafia je levotočivá (Y nahoru), takže kořen scény má `scale.z = -1`; data zůstávají v původních hodnotách.

## Stav / TODO

- [x] DTA extrakce, 4DS, scene2.bin, cache.bin, BMP + color key, alpha mapy, aditivní materiály
- [x] instancing (FREERIDE: ~15 000 umístění, ~690 modelů), obloha sledující kameru, animovaná voda
- [x] billboardy (stromy), LOD podle vzdálenosti, sloučení draw callů
- [x] noční mise – světla lamp, záře (glow), mlha z mise, env mapy
- [x] inspektor objektu, minimapa s teleportem, hledání a filtry
- [x] skrytá data (check.bin, road.bin, tree.klz, sektory, značky), chodci a provoz, porovnání misí
- [x] prohlížečka modelů + export .glb
- [x] animace postav (skinning, `.5ds`), lightmapy, TGA textury, jezdící auta, den/noc
- [x] zvuky prostředí (A0.dta, vlastní dekomprese DPCM v `tools/dta.ts`)
- [x] tramvaje a nadzemka po kolejích (check.bin typ 4/8, zastávky), auta po silniční síti z road.bin, otevírání dveří
- [x] semafory (road.bin) a zvedací mosty, hudba podle čtvrti (AB.dta, zóny `city_music_*`, jinde skladba ze skriptu mise)
- [x] řiditelné auto (V): auta z provozu mise, jednoduchá fyzika na kolizích z tree.klz, provoz před ním zastaví
- [x] skripty misí v inspektoru (zvýrazněné, jména objektů jsou odkazy, hledání i v textu skriptů)
- [x] déšť z mise (scene2 chunk 0xaef0 + přístřešky 0xaef1, mise09-*), dá se zapnout i jinde; model `tvoda01` (jediný 4DS v58 ve hře), rozbitý `9dixie2.4DS` ve složce hry se nahradí originálem z A2

## Git

Repozitář obsahuje jen zdrojáky (tahle složka `viewer`). `.gitignore` vylučuje `node_modules`, build i všechna herní data – i kdyby se sem omylem nakopírovala (`*.4ds`, `*.bmp`, `*.bin`, `*.klz`, `*.dta`, exporty `*.glb`, screenshoty). Před prvním commitem se vyplatí zkontrolovat `git status`, že v seznamu nejsou žádná herní data.

```bash
cd viewer
git init -b main
git add .
git status            # kontrola: jen src/, tools/, *.html, *.json, *.ts, README, konfigurace
git commit -m "Lost Heaven viewer"
git remote add origin <url-repozitáře>
git push -u origin main
```

Repozitář doporučuju nechat **soukromý**: kód je tvůj, ale prohlížečka je bez herních dat nepoužitelná a formáty/klíče archivů jsou z komunitních zdrojů (viz níže).

## Licence a data

Kód projektu je tvůj. **Herní data (DTA, rozbalené soubory, screenshoty) jsou chráněná autorským právem** – patří jen lokálně, nikdy je necommituj ani nenahrávej na veřejný web (`.gitignore` je vylučuje). Formáty jsou zdokumentované komunitou: MafiaHub/OpenMF & MafiaUnity (Apache-2.0), mafia-formats (hdmaster, RoadTrain), Max4dsTools (pudingus, MIT); kód zde je napsaný nově podle těchto popisů.
