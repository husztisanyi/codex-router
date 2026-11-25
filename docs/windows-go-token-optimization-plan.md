# Tokenhasználat csökkentése a Windows Codex pilotban

**Állapot:** döntésre előkészítve, 2026-11-25 (Budapest). Az optimalizálási kísérlet külön indítandó. A hibajavítás a jelenlegi feladat része.

## Döntés

A három OpenCode Go modellnél először a meglévő eszközkeresés, tömörítés és régi eszközkimenetek kezelése alapján mérjünk. A natív OpenAI modelleknél a Codex saját tömörítését és gyorsítótárát tartsuk alapnak. Egyelőre egyik útvonalhoz sem indokolt új általános tömörítő vagy minden modellre azonos, alacsonyabb kontextuslimit.

A DeepSeeknél a korábbi eszközkeresési próba 1 805 helyett 16 átadott eszközt mért. Ez egy adott munkamenet adata. Egy külön, korábbi Token Optimizer mérésben a natív ág kevesebb összes tokent használt, a fájleszközös ág pedig kevesebb gyorsítótárazatlan bemenetet. A két mérőszám eltérő döntéshez vezethet.

## Cél és határ

- **OBJECTIVE**: csökkenteni az egy elfogadott feladatra jutó felhasználást és várakozást, közben megőrizni a többfordulós folytathatóságot.
- **ALLOWED_SCOPE**: jelenleg terv és a bizonyított DeepSeek-hiba javítása. A következő mérés csak meglévő helyi Codex és engedélyezett Go útvonalakkal készüljön.
- **FORBIDDEN_SCOPE**: előzmények automatikus törlése, észrevétlen modell- vagy szolgáltatóváltás, fiók- és költési beállítások módosítása, globális újraírás.
- **ACCEPTANCE_CRITERIA / REQUIRED_EVIDENCE**: páros futások, ugyanaz a modell és effort páron belül, azonos feladat, pontos útvonal, elfogadási teszt, provider tokenadat és a mentéshez szükséges összes próbálkozás.
- **ARCHITECTURE_BOUNDARIES**: a Codex birtokolja a beszélgetést és a tömörítés kezdeményezését. A router a meglévő checkpointot és továbbítást kezeli. A számlázási vagy allowance-adat forrása a szolgáltató.
- **DEPENDENCIES / BLOCKERS**: rögzített modellkatalógus, azonos eszközfelület, ellenőrizhető modell és növekvő, reprodukálható előzmény. A Go ténylegesen használható bemeneti plafonja és a három modell költséghatása még mérendő.
- **ROLLBACK_EXPECTATION**: modellenként külön jelölt katalógusváltozat és mentés. A kontroll a jelenlegi beállítás. Egyenként visszaállítható, az alkalmazás szükség szerinti újratöltésével.

## Végrehajtási sorrend

| Hullám | Művelet | Bizonyíték és döntés |
|---|---|---|
| A. Alapmérés | DeepSeek, GLM, MiniMax és egy ténylegesen használt natív OpenAI modell. Párban futó rövid kódfeladat, nagy eszközkimenetű hibakeresés és hosszú folytatás. Hideg és meleg gyorsítótár külön. | Elfogadott feladatok, összes bemenet és kimenet, gyorsítótárazott és gyorsítótárazatlan bemenet, tömörítési és retry-hívások, első token és teljes idő. Tokenbecslés csak külön jelölve. |
| B. Go, egy változó modellenként | A DeepSeek jelenlegi küszöbéhez hasonlítsunk egy korábban tömörítő jelöltet, ha az alapmérés igazolja a késői tömörítési hibát. GLM és MiniMax saját mérése dönt a küszöbről. Külön próbában mérhető a meglévő eszközkimenet-archiválás és visszaolvasás, ha a régi kimenetek dominálnak. | A folytatás megőrzi a legfrissebb kérését, a feladatkorlátokat, a fájlhivatkozásokat és a teszteredményeket. Sikertelen tömörítés nem írja felül a használható állapotot. A jelölt csak igazolt javulás és hibamentes párok esetén marad. |
| C. Natív OpenAI, egy változó | Először az ismétlődő nagy fájl- és eszközkimenetet szűkítő olvasási munkamódot mérjük. A prompt stabil részét és a natív routolást változatlanul mérjük. A natív tömörítési küszöb módosítását csak megismételhető hosszú-chat probléma esetén vizsgáljuk. | Nő-e az elfogadott feladatok aránya, csökken-e a szükséges idő vagy a felhasználás? Az uncached csökkenés önmagában nem elfogadási feltétel. |

Egy változatot akkor érdemes bevezetni, ha az összes páros elfogadási teszt átmegy, és a jelentés a felhasználást elfogadott feladatra vetíti. A hiteles díjadatok hiányában külön közöljük az inputot, outputot és cache-adatot, pénzügyi következtetés nélkül. Azonosítsuk az első új kontextushibát, a gyorsítótár visszaesését és az elvesző döntést vagy teszthivatkozást. Ezek megszakítják az adott jelölt vizsgálatát.

## Átadás és bizonyítás

A mérési jegyzék rögzítse a router originjét, a `codex/windows-go-desktop-pilot` ág pontos HEAD-jét, az app és a node verziót, a katalógus hashét és minden próba modelljét. Kiinduló forrás `8890e174f1f1aad3bbf5ab3d151ae2c7f6838f84`. Az új javítás és az esetleges jelölt külön commitként mérendő. A tervhez még nincs teljes benchmark. Nyitott hibamód a kép és keresési előzmény, a megszakadó tömörítés, a tömörített munkamenet újranyitása, valamint az esetleges gyorsítótár-veszteség. Közös beállításmódosítás előtt kell a konkrét modellre mért eredmény és a független átnézés.
