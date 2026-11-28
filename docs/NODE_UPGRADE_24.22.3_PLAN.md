# Node 24.22.3 upgrade plan (prepared, NOT executed)

Status: **PREPARED, NOT EXECUTED**. Execute only after the current stability
window, in a short maintenance window.

Current state (measured 2026-11-28):

| Item | Value |
|---|---|
| Node | v24.13.0 |
| npm | 11.6.2 |
| Node ABI (`process.versions.modules`) | 137 |
| winget package | `OpenJS.NodeJS.24` 24.13.0 -> 24.22.3 |
| Router ports | 4202 and 4211 listening |
| Aging | enabled, deepseek `minBytes=196608`, `readbackHint=true` |

Why upgrade: 24.22.3 is a **security release** (High severity http2/tls CVEs).
It also satisfies Context Mode's Node >= 24.15 minimum, but Context Mode is a
separate decision and is **not** part of this upgrade.

---

## 1. Impact map

| Component | Uses system Node? | Action after upgrade |
|---|---|---|
| Codex app | bundled runtime; MCP servers use their configured commands | quit/relaunch Codex |
| Router (`api-forwarder.mjs`, `router.mjs`) | yes, `C:\Program Files\nodejs\node.exe` | stop/start router, health check |
| token-optimizer MCP | yes, configured `node.exe` | Codex restart; handshake + `better-sqlite3` check |
| Router harness/scripts | yes | targeted tests / monitor |
| Serena | Python via `uv`, not Node | handshake only; unaffected |
| Google Drive/plugins | Codex app runtime | no action |

Expected downtime: 5-10 minutes. No provider calls or token spend are required
for the upgrade itself.

---

## 2. Pre-flight (before stopping anything)

Run these in an elevated PowerShell **outside the Codex app**:

```powershell
node --version
npm --version
node -p "process.versions.modules"
winget list --id OpenJS.NodeJS.24
$d = "$HOME\.codex\codex-router-pilot"
Get-Content "$d\pids.json" -Raw
Get-Content "$d\tool-result-aging.json" -Raw
(Invoke-WebRequest -Uri 'http://127.0.0.1:4202/health' -UseBasicParsing -TimeoutSec 10).StatusCode
```

Record the outputs in the maintenance log. Confirm the target release and
checksums:

- `https://nodejs.org/dist/v24.22.3/SHASUMS256.txt`
  - `node-v24.22.3-x64.msi` SHA-256: `4A1AB5BDEC5434BAE58EFAE6C3E5077A011F6F1E76D2B47B7B10AF043F7DB545`
- Rollback `https://nodejs.org/dist/v24.13.0/SHASUMS256.txt`
  - `node-v24.13.0-x64.msi` SHA-256: `1A5F0CD914386F3BE2FBFAF03AD9FFF808A588CE50D2E155F338FAD5530575F18`

Optional rollback preparation (recommended): download the 24.13.0 MSI and verify
its hash before upgrading:

```powershell
$msi = "$HOME\Downloads\node-v24.13.0-x64.msi"
Invoke-WebRequest -Uri 'https://nodejs.org/dist/v24.13.0/node-v24.13.0-x64.msi' -OutFile $msi
(Get-FileHash $msi -Algorithm SHA256).Hash
```

Do **not** run the stop/upgrade steps from inside the Codex session you are
using: stopping the router or quitting Codex will end that session.

---

## 3. Maintenance sequence

1. Finish or pause all active Codex turns and router-backed runs.
2. Quit the Codex app.
3. Stop the router:

```powershell
& "$HOME\.codex\codex-router-pilot\stop-codex-router.ps1"
Get-NetTCPConnection -LocalPort 4202,4211 -State Listen -ErrorAction SilentlyContinue
```

Expected: no listeners on 4202/4211.

4. Upgrade Node (elevated; approve UAC):

```powershell
winget upgrade --id OpenJS.NodeJS.24 --accept-source-agreements --accept-package-agreements
```

If winget refuses the upgrade, use the exact version:

```powershell
winget install --id OpenJS.NodeJS.24 --version 24.22.3 --accept-source-agreements --accept-package-agreements
```

5. Open a **new** PowerShell and verify:

```powershell
node --version          # expect v24.22.3
npm --version
node -p "process.versions.modules"
winget list --id OpenJS.NodeJS.24
```

6. Start the router:

```powershell
& "$HOME\.codex\codex-router-pilot\start-codex-router.ps1"
Start-Sleep -Seconds 3
(Invoke-WebRequest -Uri 'http://127.0.0.1:4202/health' -UseBasicParsing -TimeoutSec 15).StatusCode
```

7. Start Codex and wait until the MCP servers are up.
8. Run the acceptance checks below.

---

## 4. Acceptance checks (all required)

Run from the router worktree unless noted:

```powershell
$w = "C:\Users\user\Documents\ChatGPT\AI használat\CODEX_TOKEN_EFFICIENCY_20261107\experiment-20261127\router-worktree"
Set-Location $w

node scripts\verify-token-setup.mjs --repo $w --handshake
# expect: Summary: 15 passed, 0 warnings, 0 failed

node --test test\tool-result-aging-state.test.mjs test\tool-result-recovery.test.mjs
# expect: tests 41, pass 41, fail 0

$env:CODEX_ROUTER_STATE_DIR = "$HOME\.codex\codex-router-pilot"
node -e "import('./src/tool-result-aging-state.mjs').then(m=>{console.log('enabled=',m.toolResultAgingEnabled());console.log(JSON.stringify(m.toolResultAgingOptions('opencode-go-responses/deepseek-v4.1-flash')))})"
# expect: enabled= true; {"minBytes":196608,"readbackHint":true,"minSavingsBytes":131072}
Remove-Item Env:CODEX_ROUTER_STATE_DIR

node scripts\aging-usage-report.mjs --since 2026-11-28T15:17:50Z
# expect: a valid report; verdict is informational, not a gate

Set-Location "$HOME\.codex\tools\token-optimizer"
node -e "const D=require('better-sqlite3'); const db=new D(':memory:'); db.exec('create table t(x)'); console.log('better-sqlite3 OK', process.versions.modules)"
# expect: better-sqlite3 OK 137 (or the new ABI, but the module must load)
```

Router log check:

```powershell
Get-Content "$HOME\.codex\codex-router-pilot\router.err.log" -Tail 20
Get-Content "$HOME\.codex\codex-router-pilot\startup.log" -Tail 20
```

Acceptance summary:

| Check | Pass criterion |
|---|---|
| Node | `v24.22.3` |
| npm | works |
| Router health | HTTP 200, `"ok":true` |
| Aging state | enabled, 196608, readbackHint true |
| Setup verifier | 15/15, both handshakes |
| Targeted tests | 41/41 |
| token-optimizer native module | `better-sqlite3` loads |
| Serena | 3 tools |
| Router logs | no new startup/runtime errors |

Optional small smoke test: one short Codex request through the router. Do not
run the live aging A/B or a long Desktop task in the same maintenance window.

---

## 5. Rollback

Trigger rollback if any of these persists after two restart attempts:

- router health is not 200;
- token-optimizer MCP or its native module fails;
- Codex MCP servers fail to start;
- new router errors appear.

Steps:

1. Quit Codex.
2. Stop the router.
3. Install the 24.13.0 MSI (elevated):

```powershell
msiexec /i "$HOME\Downloads\node-v24.13.0-x64.msi" /qn
```

4. New shell: `node --version` -> `v24.13.0`.
5. Start the router; health 200.
6. Start Codex; run `verify-token-setup.mjs --handshake` again.
7. Record the rollback and the exact failure in the maintenance log.

Config, router state and `usage-events.jsonl` are not migrated by the Node
upgrade; they remain in place. If only `better-sqlite3` fails, try
`npm rebuild better-sqlite3` in `~/.codex/tools/token-optimizer` before rolling
back Node.

---

## 6. After the upgrade

- Record the new Node/npm/ABI versions and the acceptance results in the
  project status/runbook.
- Reset the stability-window start date: the laptop should run a few days on
  24.22.3 before the other machines are touched.
- Do **not** install Context Mode in the same window. Context Mode is a separate
  replacement/comparison test against the existing token-optimizer + aging
  stack, not an additive install.
- Keep the 24.13.0 MSI until the first stable day on 24.22.3.