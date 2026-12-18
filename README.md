# Lost Heaven viewer – prohlížečka map Mafia 1 v prohlížeči

three.js + Vite + TypeScript. Čte **přímo původní herní formáty** (`.4ds`, `scene2.bin`, `cache.bin`, `check.bin`, `road.bin`, `tree.klz`, `.bmp`) – žádná konverze není potřeba.

Dvě stránky:
- `http://localhost:5173/` – mapa mise (`#freeride`, `#mise08-mesto`, …); `#mise08-hotel@x,y,z,yaw,pitch` otevře přesný pohled kamery (Mafia souřadnice, stupně) – tlačítko **Odkaz na tento pohled** ho zkopíruje, hodí se k porovnání se screenshotem ze hry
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

1. rozbalí potřebné DTA archivy (A1 mise, A2 modely, A4 + AC animace postav, A5 změny scény a A7 záznamy cutscén, A6 textury, z A0 jen zvuky použité v misích, cutscénách, zvuky aut, tramvají a letadel, z AA tabulky aut a titulky, z AB hudbu, a8 oficiální patch navrch) do `../extracted`
2. sloučí je s volnými soubory hry (`maps/`, `models/`, `missions/` v herní složce mají přednost, stejně jako ve hře – fungují tak i mody); jména malými písmeny, soubory jako hardlinky (nezabírají místo navíc)
3. upeče textury pro GPU: BMP → BC1/DXT1 s mipmapami (`.btx`, `.ck.btx` pro průhlednou barvu)
4. zkontroluje závislosti všech misí a zapíše `manifest.json` a `report.txt` (co kde chybí)

```
viewer-data/
  manifest.json, report.txt
  missions/<mise>/scene2.bin, cache.bin, scene.4ds, check.bin, road.bin, tree.klz
  models/*.4ds
  maps/*.bmp + *.btx / *.ck.btx
  sounds/*.wav, sounds/music/*.ogg
  tables/vehicles.bin, carindex.def, textdb_cz.def
  records/*.rep, diff/*.chg              cutscény (záznamy pohybu + objekty, které přidávají)
```

Každý krok přeskakuje hotovou práci; po změně herních souborů nebo modů stačí spustit znovu. `-- --seconds 150` omezí dobu běhu. Jakmile `viewer-data/manifest.json` existuje, dev server čte jen odtud (po přípravě dat restartuj `npm run dev`); bez něj čte postaru z herní složky a `extracted/`.

Herní složka se hledá o úroveň výš (`..`), archivy v `..` nebo `../data`. Jinde: `MAFIA_DIR="D:\Hry\Mafia" npm run dev`.

Načítání: prohlížeč smí mít jen ~6 souběžných spojení, takže tisíce malých souborů čekaly ve frontě. Klient proto požadavky sdružuje do dávek (`POST /game-api/bundle`, až 300 souborů v jedné odpovědi). Časy jednotlivých fází ukazuje panel „Měření načítání“.

Dev server servíruje herní soubory na `/game/...` (case-insensitive), nejdřív z volných složek hry (`maps/`, `models/`, `missions/` – stejně jako je upřednostňuje hra, takže fungují i mody), pak z `extracted/`.

## Ovládání

Držet myš = rozhlížení · WASD = pohyb · Q/E = dolů/nahoru · Shift = rychle · Ctrl = pomalu · L nebo checkbox = zámek myši (pohyb myši otáčí kamerou, Esc uvolní) · kolečko = základní rychlost.
Misi lze zvolit vlevo nahoře nebo v URL (`#mise08-mesto`). V konzoli je k dispozici `viewer` (scene, camera, mission).

**Chůze:** tlačítko „Chodit po mapě“ nebo F – spadneš z místa kamery na zem a chodíš (WASD, Shift běh, mezerník skok, myš rozhlížení). Kolize jsou herní data z `tree.klz` (zem, zdi, boxy budov, sloupy), takže nejde projít zdí ani propadnout pod zem; F vrátí létání. Se zapnutými zvuky jsou slyšet kroky podle povrchu pod nohama (materiál kolize → `materials.def` → zvuky Tommyho bot `f01_*.wav`).

**Střelba:** při chůzi klávesy 1–4 vytáhnou zbraň hry (Colt 1911, Thompson 1927, pumpovací brokovnice, S&W 27 Magnum – jména a zvuky ze `sounds.dat`, ikona z HUD hry), 0 ji schová. Klik střílí (se zamčenou myší drží Thompson dávku). Výstřel má zvuk a záblesk ze `effects.tbl` (denní / noční), kulka letí po kolizích `tree.klz`: podle materiálu zásahu se přehraje zvuk, efekt (jiskry a prach do zdi, tráva, voda…) a zůstane díra (beton, dřevo, plech, sklo – textury hry). Zasažená postava padne mrtvá animací hry podle místa zásahu (hlava / tělo, zepředu / zezadu) s krví, auta dostanou zásah do plechu. Kadence a rozptyl zbraní nejsou v datech, jsou nastavené ručně.

**Stíny:** zaškrtávátko „stíny aut a postav“ – stínová tělesa hry (`models/*.6ds`: karoserie aut, kusy těla po kostech) promítnutá podle slunce mise na zem; v noci zmizí.

**Auto:** tlačítko „Řídit auto“ nebo V – auto se objeví před tebou, nebo na zemi pod kamerou. Výběr: nahoře auta z provozu mise, pod nimi všechna auta hry (jména z `tables/carindex.def`, pod výběrem údaje z herní encyklopedie `carcyclopedia.def` v jazyce titulků). W plyn, S brzda a couvání, A/D zatáčení, mezerník ruční brzda, H klakson, R zpět na kola, O oprava; kamera jede za autem, myší se dá rozhlédnout. V vystoupí, auto zůstane stát a do 10 m se do něj dá znovu nastoupit.
Rychlost, zrychlení a počet rychlostních stupňů podle výkonu a hmotnosti z `tables/vehicles.bin`; zvuk motoru (se zapnutými zvuky) skládá vrstvy smyček podle otáček jako hra – zvlášť pod plynem, bez plynu a při couvání, volnoběh, řazení, pískání pneumatik, nárazy, sklo. Nárazy promáčknou karoserii v místě nárazu, rozbijí okna a světla; od 50 % poškození se z motoru kouří a auto ztrácí výkon, na 100 % motor odejde.

**Tramvaj / nadzemka:** tlačítko „Svézt se tramvají“ nebo T – nastoupíš do nejbližší tramvaje nebo vlaku nadzemky a vezeš se po kolejích, zastavuje na zastávkách. C přepíná místo (vpředu, u okna, vzadu, zvenku), N přestoupí do dalšího vozu, myš rozhlížení, T vystoupí vedle vozu. Nahoře rychlost a vzdálenost k další zastávce; zvuk jízdy, zvonění a brzd ze `sounds/tram*.wav`.

**Hodiny, letadla, vagóny:** ručičky hodin (rámy „Mala“, „Velka“, „Sekundova“ – věž na letišti v mise10-letiste, hodiny v bance mise19) jdou podle posuvníku času dne; směr ciferníku se najde paprskem do zdi za ručičkami. Letadla (speciální typ 22) tlačítkem „Vzlétnout letadla“ vzlétnou a létají po vzdušné trase z check.bin (body typu 4 ve výšce ~32 m kolem letiště), s točícími se vrtulemi a zvukem motoru; „Sledovat“ = kamera za letadlem. UFO v extreme krouží nad mapou. Vagóny (speciální typ 30, mise15-pristav) jde autem odtlačit po koleji z check.bin až k zarážce.

**Animované objekty:** modely, které mají ve 4DS příznak „animovaný“, přehrávají dokola svou animaci `models/<jméno>.5ds` (A2): ventilátory v Salieriho baru, větrníky u silnic, kolo parníku, vlajka, plachetnice a ubíhající pobřeží v mise14-parnik, plamínky svíček a petrolejky, pavučina… Mise se souborem `scene.5ds` (A1) takhle animují i rámy svého scene.4ds, pokud animace sama tvoří smyčku. Brána na letišti (mise10/16) se jen jednou trhne při nárazu ze skriptu, proto zůstává v klidu. Čte se i stará verze 5DS 4 (mávání křídel racka, poblikávání plamínku svíčky 9svicen2), jen tyhle modely žádná mapa nepoužívá a nemají příznak „animovaný“ (racci v mise15 jsou ve skutečnosti jen zvuky). Verzi 11 (zvedací mosty v mise13) prohlížečka nečte, mosty už hýbe `doors.ts`.
Objekty z `rmorf.bin` mise (prádlo na šňůrách, vlajky na autodromu a letišti, hadice pump v motorestu, voda v přístavu) se samy prolínají mezi svými morph tvary jako ve hře (zaškrtávátko „vlající prádlo a vlajky“).

**Částice:** efekty, které mise umisťuje (`effects.bin`), se dají zapnout zaškrtávátkem „kouř, oheň a fontány (částice)“ – kouř u Salieriho baru a restaurace, oheň v sudu, fontána ve vile, pára lokomotiv, kouř parníku. Nastavení částic je z `tables/effects.tbl`, sprity z modelů efektů (animované plameny, kouř s maskou průhlednosti); ve výchozím stavu vypnuto, protože význam několika hodnot je jen odvozený.

**Volné předměty:** bedny, zábradlí, poštovní schránky, plechovky a prkna plotu (scene2 speciální typ 35, ve FREERIDE jich je 286) se dají autem rozházet: odletí podle své hmotnosti ze speciálních dat (15–60 kg), převalují se a dopadnou na nejbližší stěnu, bedny ze stohu spadnou, když vyrazíš tu spodní. Při chůzi do nich jde kopnout nebo je postrkovat. Auto se o ně trochu přibrzdí. Na původní místa se vrátí po novém načtení mapy.

**Reakce chodců:** když jedeš autem (V) na chodce, většina z nich uskočí stranou (hra má 8 uskoků „uskok front left“…, vybere se ten, který skončí nejdál od dráhy auta), chvíli utíká („panika run01b“) směrem od auta – a když je tam zeď, podél ulice – a pak se zastaví ve stoji „panika stoj stativ“. Kdo uskočit nestihne nebo stojí přímo v cestě, je sražen („srazenifront/back left/right“: pád, ležení, vstávání), auto při tom zpomalí a ozve se náraz. Pohyb celého těla během animací jde z jejich `.tck` stop (root motion), nikdo neproběhne zdí a drží se terénu.

**Postavy podle skriptů:** postavy umístěné v misi (scene2 speciální typ 27) mají vlastní skript a prohlížečka ho pouští malým interpretem (`src/world/scriptActors.ts`, zaškrtávátko „postavy mise hrají podle skriptů“). Umí to, čím civilisté v misích žijí: `enemy_playanim` (kouření, gestikulace, nuda…), `enemy_move N` – chůze po chodnících z check.bin k bodu s číslem N (číslované body jsou cíle skriptů), `enemy_lookto`, `enemy_wait`, `wait`, proměnné `flt[]`, `rnd`, `if`, `goto`/`gosub`, `frm_seton` (cigareta…), a `enemy_talk` / `human_talk` jako titulek z tables/textdb (namluvené repliky ve hře nejsou). Blok `{ up … }` je „klidový program“ postavy, který běží po skončení hlavní části. Jakmile skript čeká na hráče nebo řídí misi (detektory, dialogy, auta, střelba, cut-scény), skript té postavy se zastaví a postava zůstane stát.

**Světla aut v noci:** modely aut mají vlastní „záře“ světel – plošky BILLBOARD* s texturou 2clgl.bmp (bílé reflektory, rámy LIGHTRE*) a 2cbgl.bmp (červená zadní světla LIGHTBI*, vpředu oranžové blinkry LIGHTIN*). Hra je ukazuje jen s rozsvícenými světly, takže je prohlížečka už nekreslí natrvalo (`lampGlows` v šabloně modelu). V noci (podle času dne, stejně jako pouliční lampy) svítí jedoucím autům v provozu i tvému autu reflektory a zadní světla a před autem je na silnici kužel světla; tvoje auto má navíc skutečné bodové světlo, které osvětlí auta a lidi před ním. Rozbitý reflektor (náraz) zhasne. Vypíná se zaškrtávátkem „světla aut v noci“.

**Pumpař s hadicí:** u benzínek ve FREERIDE stojí pumpař (speciální typ 25, `pumpar01.4ds`) a vedle něj hadice – jediný skinovaný model, který není člověk (`_pumpa_hadice*`, má kosti jako postava). Prohlížečka hadici načte jako postavu bez lidské kostry a drží ji v klidové pozici u stojanu. Když u hadice zastavíš auto (do 7 m, stojíš 1,2 s), pumpař zahraje `pumpar.5ds` – vezme hadici ze stojanu a tankuje – a hadice zároveň hraje `pumpar hadice.5ds`, takže ji drží v ruce. Pak ji vrátí; znovu tankuje, až odjedeš (dál než 12 m) a přijedeš znovu.

**Sektory a portály:** interiéry jsou ve scene.4ds rámy typu Sector – uzavřený obal (hull) a portály, tedy otvory (dveře, okna, konce tunelu) s rovinou, jejíž normála míří dovnitř sektoru. Prohlížečka dělá to co hra: zjistí, ve kterém sektoru je kamera (paprsek nahoru přes obal), a přes portály v zorném poli projde do sousedních sektorů (otvor, který mají dva sektory společný, je spojuje, jinak vede ven). Interiéry, které nejsou vidět, se nekreslí, a zevnitř místnosti bez výhledu ven se skryje celé město. Uvnitř haly ve FREERIDE to je 274 místo 2849 draw callů (58 tis. místo 486 tis. trojúhelníků), v kulečníkovně u Salieriho 48 místo 200; venku je úspora malá, interiéry tvoří jen pár procent geometrie. Obsah sektoru = rámy scene.4ds pod ním a objekty scene2, které k němu patří; slučování geometrie je drží v samostatných blocích. Vypíná se zaškrtávátkem „sektory a portály (výkon)“.

**Cutscény:** pokud skript mise spouští cutscénu (`recloadfull` + `loaddifferences`), objeví se řádek „▶ Cutscéna“ s výběrem. Přehraje záznam z `records/*.rep` (jízda kamery, pohyb a animace postav, auta) s objekty z `diff/*.chg` (např. bouchači s pálkami, rozbitelná okna taxíku), zvuky a dialogy s českými titulky z `textdb_cz.def`. Mezerník pauza, Tab ukáže panel, Esc konec. Animace cut-scén jsou v `A3.dta` (rozbalí je `npm run data`). Soubory `anims/*.tck` nesou dráhu pohybu k animaci stejného jména (kam postava během animace dojde a jak se otočí); prohlížečka podle nich postavy posouvá, takže např. Tommy a Paulie v misi 3 dojdou po schodech až k Vincenzovi. Pět jmen ze záznamů hra nemá vůbec; ta se mapují na nejbližší existující (`breatha1` → `breath01a`…).

Klik (nebo I při zamčené myši) = info o objektu (model, pozice, LOD, materiál; tlačítka Přiletět / Najít stejné / Otevřít model) · M = velká minimapa, klik do ní = teleport · Esc = zavřít.

Panel vlevo:
- **Vrstvy** – scene.4ds / scene2 / cache, mlha, záře lamp, světla lamp (16 nejbližších), drátový model; slider **Detail (LOD)**
- **Skrytá data** – AI cesty (check.bin), křižovatky (road.bin), kolize (tree.klz), sektory, značky světel/zvuků/kamer/skriptů
- **Život ve městě** – rozmístí chodce a auta z nastavení mise (speciální objekty „people“ a „cars“ ve scene2.bin) kolem kamery: chodci chodí po cestách z check.bin, auta jezdí po silnicích z road.bin. Kdo nechodí, stojí ve skupinkách a povídá si (gestikulace, přikyvování, střídají se v řeči), kouří nebo postává; na lavičkách v okolí sedí lidé (čtou noviny, opírají se, dávají nohu přes nohu – animace `sez*`).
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
| `src/controls/drive.ts`, `src/world/carAudio.ts`, `src/formats/vehicles.ts` | řiditelné auto (fyzika, převodovka, poškození), zvuk motoru, `tables/vehicles.bin` + `carindex.def` |
| `src/world/movers.ts` | hodiny s ručičkami, letadla, vagóny |
| `src/world/animated.ts` | modely a rámy scény s vlastní smyčkovou animací .5ds |
| `src/world/props.ts` | volné předměty (typ 35) – jednoduchá fyzika pro auto a chůzi |
| `src/world/reactions.ts` | reakce chodců na auto hráče (uskok, útěk, sražení) s root motion z `.tck` |
| `src/world/scriptActors.ts` | interpret skriptů postav mise (animace, chůze po check.bin, rozhovory s titulky) |
| `src/world/carLights.ts` | světla aut v noci (záře z modelů, kužel na silnici, reflektor hráčova auta) |
| `src/world/sectors.ts` | viditelnost interiérů přes sektory a portály scene.4ds |
| `src/world/pumps.ts` | pumpař s hadicí u benzínky natankuje zastavené auto |
| `src/world/transit.ts`, `src/controls/ride.ts` | tramvaje a nadzemka po kolejích, jízda jako pasažér |
| `src/formats/cutscene.ts`, `src/world/cutscene.ts` | cutscény: `.rep` záznamy, `.chg` změny scény, titulky; přehrávač (kamera Hermite, postavy, zvuky, repliky s pohybem úst) |
| `src/world/speech.ts` | repliky: dabing `sounds/NNNNNNNN.wav` + pohyb úst `tables/dat/NNNNNNNN.dat` (morph úst hlavy) |
| `src/formats/effects.ts` | `effects.bin` (efekty umístěné v misi), číselník `tables/effects.txt`, částice `tables/effects.tbl` |
| `src/world/particles.ts` | částice efektů mise (instancované čtverce natočené ke kameře, klíčové snímky, gravitace) |
| `src/formats/rmorf.ts`, `src/world/randomMorph.ts` | objekty, které hra sama prolíná mezi morph tvary (prádlo, vlajky, voda v přístavu) |
| `src/formats/soundTables.ts` | `tables/sounds.dat` a `materials.def` – zvuky kroků podle povrchu z `tree.klz`, zásahy kulkou |
| `src/world/shooting.ts` | střelba: zbraně, záblesky, zásahy podle materiálu (efekt, zvuk, díra), smrt postav |
| `src/formats/shadow6ds.ts`, `src/world/shadows.ts` | stínová tělesa `.6ds` a dynamické stíny aut a postav |
| `src/formats/aiseg.ts` | `clusters.seg` – oblasti AI, průchody a dveře |
| `src/ui/loadScreen.ts` | načítací obrazovky a názvy kapitol z `tables/load.def` |
| `src/ui/shotCompare.ts` | screenshot ze hry přes pohled (prolnutí / rozdíl / rozdělení) |
| `src/world/debugLayers.ts` | vrstvy „Skrytá data“ |
| `src/world/ambient.ts`, `src/world/behaviours.ts` | chodci a provoz z nastavení mise; skupinky, lavičky, kuřáci |
| `src/world/compare.ts` | porovnání dvou misí |
| `src/world/exportGltf.ts` | export do `.glb` |
| `src/ui/*.ts` | inspektor objektu, minimapa, hledání |
| `models.html`, `src/models.ts` | prohlížečka modelů |

Souřadnice: Mafia je levotočivá (Y nahoru), takže kořen scény má `scale.z = -1`; data zůstávají v původních hodnotách.

## Data hry – co je kde a co se čte

`npm run data` rozbalí všechny archivy s klíčem (13 ze 14; `ISdata.dta` je instalátor) do `extracted/` a sloučí je do `viewer-data/`.

| archiv | obsah | v prohlížečce |
| --- | --- | --- |
| A0 | 9 140 zvuků: 6 169 replik `NNNNNNNN.wav` (číslo = ID textu), prostředí, auta, kroky po povrchu, zásahy, zbraně | vše: prostředí, auta, tramvaje, dveře, **dabing** (skripty postav, cutscény), **kroky** při chůzi, **výstřely a zásahy** |
| A1 | mise: `scene2.bin`, `cache.bin`, `scene.4ds/.5ds`, `check.bin`, `road.bin`, `tree.klz`, `effects.bin`, `rmorf.bin`, `car_table.dat`, `clusters.seg` | vše kromě `car_table.dat` (kopie `vehicles.dat`) |
| A2 | 3 143 modelů `.4ds` (+ morph targety obličejů), 33 `.5ds`, 37 stínových těles `.6ds` (auta = `…S.i3d` z `carcyclopedia.def`, `shadowman`/`shadowgirl` po kostech), 6 `.3ds` (zdrojové soubory Autodesk 3DS několika rekvizit, hra je nepoužívá) | `.4ds` vč. morphu úst, `.5ds`, `.6ds` jako stíny; `.3ds` ne |
| A3, A4, AC | animace `.5ds` + root motion `.tck` | ano |
| A5, A7 | cutscény `.chg`, `.rep` | ano, vč. oddílu replik |
| A6 | textury `.bmp`/`.tga` + předpřipravené kopie hry (`.dx1`, `.565`…) | BMP/TGA; kopie nejsou potřeba |
| a8 | oficiální patch (modely, mapy, tabulky) | ano (přepisuje předchozí) |
| A9 | uložené hry, systémové soubory | ne (nic k zobrazení) |
| AA | tabulky: `vehicles.bin`, titulky `textdb_cz/en/de.def`, pohyb úst `tables/dat/*.dat`, `load.def`, `effects.txt/.tbl`, `sounds.dat`, `voices.def`, `materials.def`, encyklopedie aut a postav, písma `.gmf`, menu… | auta, titulky (volba jazyka), pohyb úst, načítací obrazovky, částice efektů, zvuky kroků, encyklopedie aut; písma ne (nemají české znaky) |
| AB | hudba `.ogg` | ano |

Rozluštěné formáty (podrobnosti v komentářích zdrojáků):

- **pohyb úst** `tables/dat/NNNNNNNN.dat`: `u32 snímků, u32 1`, pak 8 B na snímek (25 fps = jeden na 40 ms nahrávky); bajt 0 = otevření úst (koreluje s hlasitostí 0,46), 6–7 vždy 1. Bajty 1–5 jsou plynulé kanály: 4 je skoro vždy 255, 1 jde proti bajtu 0 (−0,45) a slabě s nízkými frekvencemi hlasu (+0,13), ostatní s hlasem nesouvisí – tvary rtů se z nich spolehlivě určit nedají, proto se nepoužívají. Hlavy postav mají morph (4DS SingleMorph `base`): 5 targetů ve 3 kanálech; kanál 0 = ústa (t1 otevřená čelist 4,4 cm, t2 roztažené rty, t3 úsměv, t4 našpulení), kanály 1–2 víčka a obočí (nahoru / dolů).
- **oddíl replik v `.rep`** (posledních `header[8]` bajtů): `u32 n1, n2, n3`; `n1` × 36 B (čas, mluvčí, ID textu; ID 1 = jméno herce), `n2` × 12 B komentář vypravěče (čas, délka, ID), `n3` × 44 B předmět v ruce (od, do, kost ruky, příznaky).
- **`effects.bin`**: kusy `u16 typ + u32 velikost`; 1000 = efekt (matice 4×4 + ID z `effects.txt`), 1001 = jméno objektu.
- **`effects.tbl`** (93 efektů v pořadí `effects.txt`): stejné kusy; efekt = jméno, model s částicemi (`smoke_particle.I3D` = `.4ds` se čtverci), emitory; emitor = rám modelu, 20 hodnot (posun a jeho rozptyl, velikost, průhlednost, částic za sekundu, zpoždění, doba vypouštění), rychlost + rozptyl, a klíčové snímky (trvání v ms, velikost, průhlednost, rotace, příznak 2 = gravitace). Význam odvozený z dat; první tři hodnoty klíčového snímku (u kouře 0, −15, 0) nejsou rychlost a nepoužívají se.
- **`rmorf.bin`** (12 misí): skupiny „objekt.rám“ (rám scene.4ds bez tečky), čas prolnutí v ms + náhodný přídavek, příznak 0x80 = tvary popořadě (vlajky); rámy jsou 4DS Morph s klidovým tvarem v targetu 0.
- **`sounds.dat`**: 26 kategorií, 311 zvuků (jméno, ID, soubory s kumulativní šancí v %, bloky 36 B: blízká/daleká vzdálenost, hlasitost). **`materials.def`**: záznamy 368 B, jméno povrchu a v polích 68–81 ID zvuku kroku pro boty `f00`–`f13`. Materiál trojúhelníku kolize je bajt 3 vlastností v `tree.klz`.
- **`carcyclopedia.def`**: záznamy 204 B (ID auta = soubor `<id>00.4ds`, model, zjednodušený model `…S.i3d`, jméno, 5 ID názvů barev, ID technických údajů v textdb).
- **písma `.gmf`**: `GFnt`, velikost buňky, 256 × (u0, v0, u1, šířka) do atlasu `maps/font#.tga`; jen ~100 znaků bez české diakritiky.
- **`load.def`**: záznamy 68 B (mise, obrázek, ID názvu kapitoly).
- **`clusters.seg`** („AISEG-V1.1-JIPO“, 53 souborů, všechny přečtené do bajtu): oblasti, kudy AI chodí – `u32 příznaky, f32 poloměr, vec3 střed` (u oblastí jen s dveřmi `0xCDCDCDCD`), `u32 n` + indexy bodů `check.bin`, podle příznaků 40 / 52 / 16 B směrů a šířek, pak `příznaky >> 28` bloků: 1 = dveře (pozice, `char[32]` jméno objektu, výška), 2 = průchod k sousední oblasti (pozice, 3 směry, šířka; někde o 8 B delší – délka se pozná podle platné další oblasti).
- **`.6ds`** stínová tělesa: `"6DS\0"`, verze 2, FILETIME, počty vrcholů / indexů / objektů, vrcholy, trojúhelníky, objekty (počet vrcholů a trojúhelníků, jméno rámu nebo kosti). Auta mají jeden kus na `BODY`, lidé kus na každou kost.
- **`materials.def` – zásahy**: pole 1 = zvuk zásahu kulkou (`h_*.wav`), 7 = díra po kulce (2 beton `2dirbet`, 3 dřevo `2dirdre`, 4 plech `2dirple`, 5 sklo `2dirsklo`), 8 = efekt zásahu (`hit_stonewall`, `hit_grass`, `hit_water`…); pole 0, 2–6 jsou další zvuky (náraz auta `c_*`, pád těla `b_*` …).

Nezapojeno: tvary rtů z bajtů 1–5, herní písma (chybí čeština), `.3ds` (hra je nečte). Parametry zbraní (kadence, rozptyl, broky) v datech nejsou (jsou v `game.exe`), prohlížečka je nastavuje ručně; stíny hra kreslí stencilem z těles `.6ds`, prohlížečka stejná tělesa promítá na rovinu země.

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
- [x] plynulý čas dne (posuvník 0–24 h, ▶ přehrání): světla, mlha, obloha, lightmapy, lampy; u dvojic den/noc se po puštění posuvníku načte druhá verze mapy
- [x] lepší řízení: všechna auta hry, výkon a převodovka z vehicles.bin, vrstvený zvuk motoru, promáčknutí karoserie, rozbitá skla, kouř
- [x] víc animací lidí: skupinky, co si povídají, lidé na lavičkách, kuřáci
- [x] hodiny s ručičkami podle času dne, létající letadla (trasa z check.bin), vagóny k odtlačení
- [x] animované objekty (.5ds modelů a scene.5ds): ventilátory, větrníky, kolo parníku, plameny
- [x] volné předměty (bedny, zábradlí, schránky) rozházitelné autem a kopnutím
- [x] reakce chodců na auto: uskok, útěk, sražení (animace hry + root motion z .tck)
- [x] postavy mise podle svých skriptů (typ 27): chůze po bodech, animace, rozhovory s titulky
- [x] světla aut v noci: reflektory, zadní světla, kužel světla na silnici
- [x] sektory a portály: nekreslí se neviditelné interiéry, zevnitř místnosti se skryje město
- [x] pumpař s hadicí natankuje zastavené auto; stará verze 5DS 4
- [x] jízda tramvají / nadzemkou jako pasažér (4 místa, zvuky, zastávky)
- [x] cutscény ze skriptů misí (93 záznamů): kamera, postavy, objekty z `.chg`, zvuky a titulky
- [x] déšť z mise (scene2 chunk 0xaef0 + přístřešky 0xaef1, mise09-*), dá se zapnout i jinde; model `tvoda01` (jediný 4DS v58 ve hře), rozbitý `9dixie2.4DS` ve složce hry se nahradí originálem z A2
- [x] lightmapy umístěných modelů (`objekt.rámec` ve scene2.bin); modely nahrazené modem dostanou průměrné světlo originálu; jas lightmap jako ve hře (textura × lightmapa × 2 v gamma prostoru)
- [x] texture packy: přesná průhledná barva z 8bitových originálů (`colorkeys.json`), bez tmavých lemů na okrajích BC1 textur
- [x] porovnání se hrou: screenshot přes pohled (prolnutí / rozdíl / rozdělení, Ctrl+V), přepínač **originální data hry (bez modů)** – modely, textury a mise přímo z DTA (`orig/…` v dev serveru)
- [x] dabing a pohyb úst: repliky postav ze skriptů (prostorově u mluvčího) i z cutscén (oddíl replik `.rep`, komentář vypravěče), titulky česky / anglicky / německy
- [x] načítací obrazovky a názvy kapitol (`load.def`), efekty mise ve skrytých datech (`effects.bin`)
- [x] částice efektů z `effects.tbl` (kouř, oheň, fontána, pára; volba „kouř, oheň a fontány“), vlající prádlo a vlajky (`rmorf.bin`), kroky podle povrchu při chůzi (`materials.def` + `sounds.dat`), encyklopedie aut u výběru auta
- [x] střelba při chůzi (4 zbraně hry, zvuky, záblesky, zásahy a díry podle povrchu, smrt postav animacemi hry), dynamické stíny aut a postav (`.6ds`), oblasti AI ve skrytých datech (`clusters.seg`)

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
