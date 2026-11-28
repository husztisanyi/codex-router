# Codex Router átadás az Andor PC-re

Aktuális, letölthető laptop-snapshot: **2026-11-28**. Az alábbi tag és branch
együtt tartalmazza az OpenAI API-s Terra/Sol útvonalat, a DeepSeek
duplikált-eszköz javításait, a Windows PowerShell 5.1-es helyreállításokat, a
modellválasztó rendezését és a MiniMax `invoke` szövegként szivárgó hívásainak
helyreállítását. Az andori telepítés ugyanezen a napon élő hatmodell-es
elfogadáson esett át; a bizonyítékokat a
`codex-router-andor-runtime-acceptance-20261128.md` fájl rögzíti.

## Cél

Az Andor PC Windows Desktop Codexében ugyanaz a modell-routing legyen használható, mint a laptopon:

- OpenCode Go: DeepSeek V4.1 Flash, GLM-5.3, GLM-5.3-Flash, MiniMax M3.1 Flash;
- helyi modellek: Andor Qwen és szükség esetén Mac Studio;
- OpenAI API-kulcsos modellek: **Terra (api)** és **Sol (api)**;
- a választó sorrendje: kínai modellek, helyi modellek, OpenAI modellek;
- Minden útvonalon választható legyen a támogatott reasoning effort;
- Terra és Sol alapértéke **medium** legyen;
- a Terra/Sol útvonal **500 000 tokenes kontextust**, **425 000 tokenes automatikus tömörítést**, Responses Lite-ot és standalone searchöt használjon;
- a hívás soha ne a bájtalapú `estimatedInputTokens` alapján csökkentse a kimeneti limitet;
- a katalógus és a runtime modellállapot eltérése esetén a build álljon le.

## Igazolt forrás

- Branch: `codex/openai-api-hybrid`
- Fork: https://github.com/husztisanyi/codex-router/tree/codex/openai-api-hybrid
- Kiinduló commit: `da10e557`
- Utolsó implementációs commit: `d5a33c9d` (`fix: constrain escaped MiniMax invoke matching`)
- Letölthető, változatlan snapshot tag: `andor-ready-20261128`
- GitHub forrásarchívum: https://github.com/husztisanyi/codex-router/archive/refs/tags/andor-ready-20261128.zip
- A részletes technikai indoklás a repóban: `docs/openai-api-stateless-reasoning.md`, `docs/windows-go-pilot-patch.md` és `docs/windows-powershell-51-router-recovery.md`.
- A 2026-11-28-i andori futási elfogadás: `docs/codex-router-andor-runtime-acceptance-20261128.md`.
- A hasonló nyilvános javítások és azok kapcsolata: `docs/upstream-fix-research-20261128.md`.
- A laptopos kiindulási állapot bizonyítottan futott: 4202 health `ok:true`, `degraded:[]`; a Terra-medium aktív alapérték; a katalógus 500 000/425 000-es Terra/Sol méretezést, Responses Lite-ot és standalone searchöt használt.
- A 4211 listenere tokennel védett lehet. A token nélküli `401` önmagában nem jelenti azt, hogy a router hibás; az üzemállapot elsődleges ellenőrzése a 4202-es launcher által kezelt health végpont.

## Végrehajtási prompt

Dolgozz autonóm módon az Andor PC-n, Windows PowerShell alatt. Először bizonyítsd a célt: `%USERPROFILE%\.codex`, a Desktop Codex telepített verziója, a router repo/worktree, branch, HEAD és a jelenlegi router health. Készíts időbélyeges biztonsági mentést a következő együttes állapotról: `config.toml`, `user-models.json`, `generic-providers.json`, `provider-credentials.json`, `merged-models.json`, `native-models.json`, `model-picker.json`, valamint az aktív launcherek. Titkot ne írj dokumentumba, parancsba vagy Gitbe.

### 1. Repo és függőségek

Használd a változatlan `andor-ready-20261128` taget. Ha még nincs cél checkout:

```powershell
git clone --branch andor-ready-20261128 --single-branch https://github.com/husztisanyi/codex-router.git "$env:USERPROFILE\Documents\Codex\codex-router"
Set-Location "$env:USERPROFILE\Documents\Codex\codex-router"
npm ci
```

Ha már van működő router checkout, először ellenőrizd a dirty state-et, majd
checkoutold ugyanezt a taget. Ne írd felül a felhasználó helyi konfigurációját
vagy a nem ehhez a feladathoz tartozó módosításokat.

```powershell
git fetch --tags origin
git checkout --detach andor-ready-20261128
git rev-parse HEAD
```

A `git rev-parse HEAD` eredménye egyezzen a taghez tartozó commit hashsel. A
fő fejlesztési branch ezután tovább mozoghat; az Andor telepítés ebből a
tagből reprodukálható.

### 2. OpenCode Go

A Go előfizetést az OpenCode Console-ban kell aktiválni:

1. Nyisd meg az OpenCode Console-t: https://opencode.ai/console
2. Jelentkezz be ugyanazzal a jóváhagyott OpenCode-fiókkal, amellyel a laptopon az előfizetés aktív. Nyisd meg a **Go** plans/subscriptions részt, és ellenőrizd, hogy a megfelelő Personal workspace-ben Go, Go Plus vagy Go Teams előfizetés van.
3. A szolgáltatás hivatalos leírása és a modellek karbantartott listája: https://opencode.ai/docs/console/go/
4. A Console fiók/workspace API-key kezelőjében hozz létre vagy másolj ki egy kulcsot. A kulcsot ne küldd el, ne mentsd dokumentumba, shell-historyba vagy Gitbe.
5. A kulcsot csak a router védett, interaktív credential-tárolójába írd:

```powershell
.\codex-router.ps1 provider-key opencode-go set
```

Ezután engedélyezd a teljes OpenCode Go családot:

```powershell
.\codex-router.ps1 providers enable opencode-go
```

### 3. OpenAI API

Az API-kulcsot a jóváhagyott Infisical-projektben `OPENAI_API_KEY_Desktop_Codex` néven keresd. Ez külön, pay-as-you-go OpenAI API-finanszírozás; a ChatGPT-előfizetéses natív modellek authja ettől független marad. A titkot közvetlenül a router védett tárába írd, ne környezeti változóba, ne a beszélgetésbe és ne a jelentésbe.

Ha az `openai-api` generic provider még nem létezik:

```powershell
.\codex-router.ps1 providers generic add openai-api `
  --name "OpenAI API" `
  --base-url "https://api.openai.com/v1" `
  --adapter openai-responses `
  --public-only `
  --description "OpenAI API pay-as-you-go models, explicit and separate from the ChatGPT subscription."
```

A kulcs mentése:

```powershell
.\codex-router.ps1 providers generic credential openai-api set
```

Kapcsold be és ellenőrizd:

```powershell
.\codex-router.ps1 providers generic enable openai-api
.\codex-router.ps1 providers generic show openai-api
.\codex-router.ps1 providers generic credential openai-api status
```

### 4. API-modellek runtime metaadata

A `user-models.json` fájlban a Terra és Sol entrynek legalább ezeket az értékeket kell tartalmaznia. A meglévő felhasználói entryket merge-old, ne töröld a nem kapcsolódó modelleket.

```json
[
  {
    "slug": "openai-api/gpt-6.1-terra",
    "upstreamModel": "gpt-6.1-terra",
    "provider": "openai-api",
    "displayName": "Terra (api)",
    "priority": 100,
    "contextWindow": 500000,
    "autoCompact": 425000,
    "defaultEffort": "medium",
    "inputModalities": ["text", "image"],
    "searchTool": { "mode": "standalone" }
  },
  {
    "slug": "openai-api/gpt-6.2-sol",
    "upstreamModel": "gpt-6.2-sol",
    "provider": "openai-api",
    "displayName": "Sol (api)",
    "priority": 101,
    "contextWindow": 500000,
    "autoCompact": 425000,
    "defaultEffort": "medium",
    "inputModalities": ["text", "image"],
    "searchTool": { "mode": "standalone" }
  }
]
```

A reasoning ladderet a kurátorozás vagy a célgépen elérhető natív Terra/Sol metadata alapján kell kitölteni. Ne adj hozzá olyan effort szintet, amit az adott Codex build nem ismer.

### 5. Helyi modellek

- Őrizd meg az Andor PC-n már működő helyi `andor` route-okat.
- A kívánt látható nevek: `auto local (Andor)` és `Qwen-iq4 (Andor)`.
- A Mac Studio route csak akkor kerüljön a katalógusba, ha a Tailscale bridge és a helyi végpont ténylegesen elérhető.
- Helyi route kapacitását ne emeld a ténylegesen mért context/compaction fölé.

### 6. Native katalógus és publikálás

Állítsd be a router state directoryt, frissítsd a natív Codex katalógust a router saját támogatott parancsával, majd végezd el a statikus ellenőrzéseket:

```powershell
$env:MODEL_ROUTER_STATE_DIR = "$env:USERPROFILE\.codex\codex-router-pilot"
.\codex-router.ps1 refresh-catalog
npm run check
```

A natív forrásfájl jelenleg `native-models.json`. A builder a `scripts/build-windows-go-pilot-catalog.mjs`; a `user-models.json` és a publikált katalógus context/compaction/search értékeit egyezteti, hiányzó natív authority vagy eltérés esetén hibával leáll. Ezért előbb javítsd a runtime metadata-t, utána futtasd:

```powershell
node scripts/build-windows-go-pilot-catalog.mjs `
  "$env:MODEL_ROUTER_STATE_DIR\native-models.json" `
  "$env:MODEL_ROUTER_STATE_DIR\merged-models.json"
```

Sikeres build után a Terra és Sol entryben mindkét helyen 500000/425000 legyen; a publikált entryben `use_responses_lite: true` és `supports_search_tool: true` legyen.

### 7. Desktop config

A router által generált caller-capability URL-t ne találd ki és ne másold a laptopról. A router saját install/config flow-ja generálja. A root beállítások végállapota:

```toml
model = "openai-api/gpt-6.1-terra"
model_provider = "openai"
model_reasoning_effort = "medium"
model_catalog_json = "C:/Users/<ANDOR_WINDOWS_USER>/.codex/codex-router-pilot/merged-models.json"
openai_base_url = "http://127.0.0.1:4202/_codex-router/<GENERATED_LOCAL_CAPABILITY>/v1"
```

A `<GENERATED_LOCAL_CAPABILITY>` helyére a helyi router által generált érték kerül. A beszélgetésben és a dokumentumban ezt redigáltan kell kezelni.

### 8. Indítás és elfogadás

Használd a meglévő, ellenőrzött router-launchert. Ne indíts kézzel második routert.

Elfogadási ellenőrzések:

1. `/health` eredménye: `ok: true`, `degraded: []`.
2. A router és a forwarder a configban és a launcherben szereplő azonos
   portpáron figyel, a process ownership a várt service-launcherhez tartozik.
   A jelenlegi Andor telepítés ezt szándékosan a 4222/4203 páron teszi; más
   gépen a generált 4202/4211 érték is helyes, ha minden réteg egyezik.
3. A model pickerben látható a négy OpenCode Go modell, az Andor local route, a Terra (api), Sol (api), valamint a natív OpenAI modellek.
4. Terra és Sol esetén a selector mutatja a low, medium, high, xhigh, max és ultra szinteket, ahol a cél Codex build támogatja őket.
5. Terra default `medium`, Sol default `medium`.
6. Egy Terra-medium és egy Sol-medium többkörös, toolos kérés HTTP 200/státusz `completed` legyen.
7. A usage rekordban legyen pozitív `inputTokens`; az `estimatedInputTokens` hiányozzon, és a top-level eszközfelület legyen `providerToolCount: 0`, `providerToolSchemaBytes: 0`.
8. A katalógus és a runtime user model context/compaction/search értékei egyezzenek.
9. Ne állítsd le a routert aktív modellhívás közben. Ha restart kell, előbb várd meg az idle állapotot.
10. `service.mjs install` után a scheduled task legyen `Running` és
    `enabled:true`; a `service.mjs status --json` eredménye pedig
    `{"installed":true,"loaded":true,"state":"running"}`. A task XML-jét a
    változtatás előtt mentsd a state `backups` könyvtárába.

### 9. Rollback

Hiba esetén együtt állítsd vissza a `user-models.json`, `merged-models.json`, `native-models.json`, `generic-providers.json`, `provider-credentials.json`, `model-picker.json` és `config.toml` mentett állapotát. Csak a katalógus vagy csak a user-model visszaállítása tiltott, mert eltérő kimeneti budgetet okozhat. Visszaállítás után indítsd újra a routert, ellenőrizd a healthet és egy API usage rekordot.

## Jelentés

A cél Codex a végén adjon:

- az OpenCode Console fiókban ellenőrzött előfizetési szintet (Go/Go Plus/Go Teams), titok és számlázási adat nélkül;
- a tényleges config- és state-könyvtárat;
- branch/HEAD-et;
- az engedélyezett provider-routingokat;
- a Terra/Sol metadata pontos értékeit;
- health-, tool-schema- és usage-bizonyítékot;
- minden fennmaradó blokkolót;
- a rollbackhez használt biztonsági mentés helyét.

Jelszót, API-kulcsot, caller capabilityt vagy privát tokent soha ne másolj a jelentésbe, Gitbe vagy Drive-csomagba.
