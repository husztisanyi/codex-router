# Portable token-optimization setup (v2, 2026-11-28)

This is the hand-off runbook for reproducing the measured token-optimization
setup on the other Codex machines: **Andor PC (Windows)**, **Mac Studio
(macOS)** and **Boldi MacBook (macOS)**.

Verification boundary: every step below was executed and verified on Windows on
2026-11-28. The macOS commands use the same tools and paths but have **not yet
been executed on Mac hardware**. Installation on the three target machines has
**not** been performed yet. Treat the first Mac install as a supervised pilot,
then update this document with what differed.

Two profiles:

| Profile | Needed on | Components |
|---|---|---|
| **A. Codex client** | every machine | Serena MCP, token-optimizer MCP, per-repo `jsconfig.json`, cache discipline |
| **B. Local router** | only machines that run the custom model router | router source + provider config, per-model aging floor, conditional closing instruction |

A machine can be A only. Do not install the router or enable aging on a machine
that does not route traffic through it.

Evidence package: `CODEX_TOKEN_EFFICIENCY_20261107/experiment-20261127/`
(status: `PASS_WITH_LIMITS`). Portable source: fork branch `codex/token-opt-harness`; the aging patch is `101cb333`.

---

## 1. Inventory: what is installed and why

| Component | Version | Purpose | Measured effect | Main risk |
|---|---|---|---|---|
| Serena (LSP/MCP) | 2.1.0 | symbol-level code navigation | symbol reads -13% to -52% tool-output tokens; Python repo -18.4% total | ~1,930-token session overhead; 80-110 s first warm-up |
| token-optimizer MCP | 7.9.0 | cached/compressed tool output (`smart_read`, `smart_grep`, ...) | 31.2% all-time tool-traffic saving on this machine; last 7 days -1.77% (mixed) | can expand small outputs; not a provider-billing benchmark |
| `jsconfig.json` | per repo | makes JS/TS cross-file reference search work | 90/90 reference sites found at +0.9% tokens (parity) | without it the search returns **nothing, silently** |
| Router aging | patch `101cb333` | replaces a large, already-read tool result with a 3.2 KB receipt after verified readback | 200 KiB -> 213,534 B to 5,749 B; 13/13 gates; 1 read | model-specific completion risk; cache economics |
| Conditional closing instruction | prompt | makes the model read the archive once, then answer | 5/5 correct with 1 read/turn in the measured arm | must be combined with a per-model control arm |

Not installed by this runbook: Context Mode (needs Node >= 24.15; host has
24.13), RTK global hook (rejected: it can swallow decision-relevant lines).

---

## 2. Prerequisites

| Tool | Check | Windows | macOS |
|---|---|---|---|
| Codex | `codex --version` | already installed | already installed |
| Node | `node --version` (>= 22; 24.13 tested) | https://nodejs.org | `brew install node` |
| npm | `npm --version` | ships with Node | ships with Node |
| uv | `uv --version` | `winget install --id astral-sh.uv -e` | `brew install uv` |
| git | `git --version` | required for the router profile | required for the router profile |

`uv` provisions Serena's Python runtime (3.11-3.14); no separate Python install
is required. Serena downloads its language servers on first use, so the first
symbol call needs network access.

Before editing anything, back up `~/.codex/config.toml`:

```powershell
Copy-Item "$HOME\.codex\config.toml" "$HOME\.codex\config.toml.bak-$(Get-Date -Format yyyyMMdd-HHmm)"
```

```bash
cp ~/.codex/config.toml ~/.codex/config.toml.bak-$(date +%Y%m%d-%H%M)
```

---

## 3. Serena install and configuration

### 3.1 Install

```bash
uv tool install serena-agent
serena --version            # expect: Serena 2.1.0 (or newer)
serena init -b LSP          # writes ~/.serena/serena_config.yml
```

Executables:

- Windows: `C:\Users\<you>\.local\bin\serena.exe`
- macOS: `/Users/<you>/.local/bin/serena`

If `serena` is not found, add that directory to `PATH`.

### 3.2 Register the MCP server

Append to `~/.codex/config.toml` (keep every existing block):

```toml
[mcp_servers.serena]
command = 'C:\Users\<you>\.local\bin\serena.exe'   # macOS: '/Users/<you>/.local/bin/serena'
args = [
    'start-mcp-server',
    '--context', 'codex',
    '--project-from-cwd',
    '--enable-web-dashboard', 'false',
    '--open-web-dashboard', 'false',
]
startup_timeout_sec = 180.0
tool_timeout_sec = 120.0
```

Notes:

- `--project-from-cwd` activates the repository Codex starts in (nearest
  ancestor with `.git` or `.serena/project.yml`). Without it, call
  `activate_project` first.
- The dashboard flags prevent a browser window from opening.
- Restart Codex after the change. Start-up gets 10-15 s slower because the
  server is launched eagerly; that is expected.
- **Desktop app registry / stale runtime state:** the Codex desktop app may keep
  an MCP server in its own registry instead of (or in addition to)
  `config.toml`. Check both `codex mcp list --json` and the thread tool catalog
  (`mcp__serena`). A `config.toml` backup alone is not proof that Serena is
  registered; an audit that reads only `config.toml` is incomplete. If Serena
  is missing from `config.toml` but present in the tool catalog, this may be a
  separate desktop registry **or** the running app still holding the tool list
  from before the block was removed. Do not assume persistence: restart Codex
  and re-check. If it disappears, re-add the block to `config.toml`.

Validate the TOML before restarting:

```bash
python -c "import tomllib,os;d=tomllib.load(open(os.path.expanduser('~/.codex/config.toml'),'rb'));print(d['mcp_servers']['serena']['command'])"
```

### 3.3 Handshake check (no Codex restart needed)

```bash
printf '%s\n' \
 '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}' \
 '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
 '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
 | serena start-mcp-server --context codex --project-from-cwd --enable-web-dashboard false --open-web-dashboard false
```

Expected: `serverInfo.name = "Serena"`, version 2.1.0, and exactly three tools:
`activate_project`, `initial_instructions`, `serena_repl`.

On Windows, use the verifier instead of the `printf` pipeline:

```powershell
node scripts/verify-token-setup.mjs --repo <repository> --handshake
```

### 3.4 Per-repository setup

Add `jsconfig.json` to the repository root:

```json
{
  "compilerOptions": {
    "allowJs": true,
    "checkJs": false,
    "module": "esnext",
    "moduleResolution": "bundler",
    "target": "es2022",
    "noEmit": true,
    "resolveJsonModule": true
  },
  "include": ["src/**/*.mjs", "scripts/**/*.mjs", "test/**/*.mjs"],
  "exclude": ["node_modules", "apps", "docs-site", "v2_agent"]
}
```

Adjust `include`/`exclude` to the repository. Add to `.gitignore`:

```gitignore
# Serena (LSP/MCP) local project state
.serena/
```

### 3.5 Measured results and limits

| Item | Value |
|---|---|
| First symbol call after start | 80-110 s (language-server index), then 1-6 s |
| Session overhead | ~1,930 tokens (`initial_instructions`) |
| Symbol body / module overview | -13% to -52% tool-output tokens |
| Reference hunt, JS **with** `jsconfig.json` | 90/90 sites found, +0.9% tokens (parity) |
| Reference hunt, JS **without** `jsconfig.json` | 0 sites, no error |
| Python repository (3 tasks) | -18.4% total; references -15.2% |
| Codex start-up | +10-15 s while the MCP server spawns |

Use Serena for "show me this symbol / this file's symbols"; keep `rg` for quick
reference hunts; never bulk-read files through it. On a short task the fixed
session overhead can outweigh the savings.

---

## 4. token-optimizer MCP install and configuration

### 4.1 Install (pinned, no runtime `npx @latest`)

Windows:

```powershell
$dir = "$HOME\.codex\tools\token-optimizer"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
Set-Location $dir
npm init -y
npm install --save-exact --no-audit --no-fund @ooples/token-optimizer-mcp@7.9.0
```

macOS:

```bash
mkdir -p ~/.codex/tools/token-optimizer
cd ~/.codex/tools/token-optimizer
npm init -y
npm install --save-exact --no-audit --no-fund @ooples/token-optimizer-mcp@7.9.0
```

### 4.2 Register the MCP server

```toml
[mcp_servers.token-optimizer]
command = 'C:\Program Files\nodejs\node.exe'   # macOS: output of `which node`
args = ['C:\Users\<you>\.codex\tools\token-optimizer\node_modules\@ooples\token-optimizer-mcp\dist\server\index.js']
startup_timeout_sec = 60.0
tool_timeout_sec = 30.0

[mcp_servers.token-optimizer.env]
DO_NOT_TRACK = "1"
TOKEN_OPTIMIZER_AUTO_INSTALL = "0"
TOKEN_OPTIMIZER_BEACON = "0"
TOKEN_OPTIMIZER_CACHE_DIR = 'C:\Users\<you>\.codex\tools\token-optimizer\state\cache'
TOKEN_OPTIMIZER_CLIENT = "codex"
TOKEN_OPTIMIZER_COMPACT_WINDOW = "0"
TOKEN_OPTIMIZER_DEFAULT_ROUTING = "0"
TOKEN_OPTIMIZER_DISABLE_FEATURES = "auto_repair"
TOKEN_OPTIMIZER_HOME = 'C:\Users\<you>\.codex\tools\token-optimizer\state'
TOKEN_OPTIMIZER_PROXY = "0"
TOKEN_OPTIMIZER_SETTINGS = 'C:\Users\<you>\.codex\tools\token-optimizer\state\unused-client-settings.json'
TOKEN_OPTIMIZER_TELEMETRY = "0"
TOKEN_OPTIMIZER_TOOL_PROFILE = "files"
TOKEN_OPTIMIZER_UPDATE_CHECK = "0"
TOKEN_OPTIMIZER_VERSION = "7.9.0"
```

On macOS, replace both paths with `/Users/<you>/.codex/tools/token-optimizer/...`.
`TOKEN_OPTIMIZER_SETTINGS` intentionally points at a non-existent file on this
machine so the package's own client settings stay inert; it can be omitted.

### 4.3 Verify

Expected: seven tools - `expand`, `get_cached`, `smart_read`, `smart_write`,
`smart_edit`, `smart_glob`, `smart_grep`.

### 4.4 Measured effect and policy

Local analytics DB on 2026-11-28 (`token-optimizer-savings --format json`):

| Window | Operations | Tokens saved | Savings |
|---|---|---|---|
| All time | 2,836 | 635,902 of 2,039,245 | **31.2%** |
| Last 7 days | 449 | -7,846 | **-1.77%** |

These are **tool-output token estimates**, not provider invoices, and the
7-day window was negative. Policy: use `smart_read`/`smart_grep` for large or
repeated files; do not route small reads through it; keep the version pinned
and measure per machine before claiming a saving.

Run the local report:

```bash
node ~/.codex/tools/token-optimizer/node_modules/@ooples/token-optimizer-mcp/dist/savings/cli.js --format json
```

---

## 5. Router-side aging (Profile B only)

### 5.1 What it does

The router may replace a large tool result the model has already acted on with
a ~3.2 KB receipt after a verified archive readback. Safety properties:

- the **four newest** tool results are never touched (`frontier = 4`);
- nothing is rewritten until the model has acted on the result;
- omission requires a signed readback proof (30-minute TTL, scope-level);
- short sessions therefore see no rewrite at all; savings start from the fifth
  tool result.

### 5.2 Per-model floor and cache economics

The break-even payload is `receipt / cache-read price ratio`:

| Cache-read share of input | Break-even payload | Typical provider | Recommended floor |
|---|---|---|---|
| ~2% | ~160 KiB | DeepSeek | **192 KiB** |
| ~10% | ~32 KiB | Anthropic, Qwen explicit | 32 KiB (default) |
| ~25% | ~13 KiB | Zhipu GLM | 16 KiB |
| ~50% | ~6 KiB | older OpenAI | 32 KiB (default) |
| no cache | 0 | cold first send | 32 KiB (default) |

No provider gives free cache: DeepSeek/Gemini implicit caching has no separate
write fee but a cheaper read; Anthropic charges 1.25x (5 min) or 2x (1 h) to
write and 0.1x to read; Qwen explicit is ~125% write / ~10% read; GLM implicit
is ~25%; newer OpenAI models are 1.25x (30 min) / 2.5x (12 h) write. Cache reads
are never zero, so "cache discipline" means: **do not rewrite the beginning of
the conversation**.

### 5.3 State file

Live state: `~/.codex/codex-router-pilot/tool-result-aging.json`

```json
{"version":1,"enabled":true,"nativeEnabled":false,"retentionTtlDays":7,
 "readbackHintModels":["opencode-go-responses/deepseek-v4.1-flash"],
 "modelMinBytes":{"opencode-go-responses/deepseek-v4.1-flash":196608}}
```

Rules:

- global default is **off**;
- enable per model only after a control run shows the model can finish the task;
- always pair it with the conditional closing instruction:
  *"If the archived result is not in the context, read it once, then answer."*
- if the model stalls or loops, remove that model from `readbackHintModels` and
  `modelMinBytes`;
- rollback is `"enabled": false`; the file is read per request, no restart.

### 5.4 Deploy the floor patch (three source files)

Older router checkouts silently clamp the floor to 32 KiB. The patch is
`101cb333` on `codex/token-opt-harness`. It changes:

- `src/tool-result-aging.mjs` - adds `TOOL_RESULT_AGING_MAX_FLOOR_BYTES = 256 KiB`;
- `src/tool-result-aging-state.mjs` - accepts and preserves floors up to 256 KiB;
- `src/tool-result-recovery.mjs` - the savings guard never drops below a raised floor;
- the two matching tests.

Apply it by cherry-pick or by copying those three source files (plus tests) from
the patched tree. Then:

```powershell
node --check src\tool-result-aging.mjs
node --check src\tool-result-aging-state.mjs
node --check src\tool-result-recovery.mjs
node --test test\tool-result-aging-state.test.mjs test\tool-result-recovery.test.mjs
.\restart-codex-router.ps1
```

Verify with the **router state directory** set (otherwise the module reads the
wrong default path and reports `disabled`):

```powershell
$env:CODEX_ROUTER_STATE_DIR = "$HOME\.codex\codex-router-pilot"
node -e "import('./src/tool-result-aging-state.mjs').then(m=>{console.log('enabled=',m.toolResultAgingEnabled());console.log(JSON.stringify(m.toolResultAgingOptions('opencode-go-responses/deepseek-v4.1-flash')))})"
```

Expected:

```text
enabled= true
{"minBytes":196608,"readbackHint":true,"minSavingsBytes":131072}
```

Health check: `GET http://127.0.0.1:4202/health` must return HTTP 200 with
`"ok":true`.

On this machine the production checkout is `~/.codex/codex-router-pilot/router-src`
(branch `codex/openai-api-hybrid`); the deployment was committed locally as
`dac3251d` on 2026-11-28. Windows start-up uses the scheduled tasks
`CodexRouterStartup` and `CodexRouterWatchdog`. macOS has no equivalent
scheduled task here yet; use the router repository's `install.sh` and add a
launchd/login item only after testing it.

### 5.5 Measured acceptance

Live A/B with a 192 KiB floor (DeepSeek):

- 200 KiB payload: 213,534 B -> 5,749 B (-97.3%), 13/13 gates, 1 archive read,
  correct answer;
- 48 KiB payload: 51,978 B untouched, no pending footer (correctly below floor);
- warm economics: -66,688 cached tokens / +1,572 uncached tokens; break-even
  cache-read ratio 2.36% at 200 KiB; 48 KiB is 9.3% and not worth it;
- real multi-step Desktop-shaped task: 6 rounds, 341,206 B upstream in round 5,
  one archive read, final round 8,760 B, `correct: true`.

The Desktop task ran on the patched worktree router. The same three-file patch
was deployed to the production router afterwards; its configuration parse and
health were verified, but a full production-traffic aging event has not been
observed since that restart. Confirm it in `usage-events.jsonl` on the next long
session.

---

## 6. Codex `config.toml`: merge, do not replace

Append the two MCP blocks to the existing file. Never replace the whole file:
it contains machine-specific provider, project-trust, plugin and memory
settings. Never copy credentials, API keys, caller keys or provider tokens into
this document or into another machine's config.

MCP servers can also live in the desktop app's own registry, or the running app
may still show a tool list loaded before a `config.toml` change. `config.toml`
is not a complete inventory: check `codex mcp list --json` and the thread tool
catalog, then restart Codex to distinguish a persistent registry from stale
in-memory state.

Router-profile machines additionally need the machine-specific entries that
this machine uses:

```toml
model = "opencode-go-responses/deepseek-v4.1-flash"
model_provider = "openai"
openai_base_url = "http://127.0.0.1:4202/<secret-path>/v1"
model_catalog_json = "C:/Users/<you>/.codex/codex-router-pilot/merged-models.json"

[model_providers.opencode-go]
name = "OpenCode Go"
base_url = "https://opencode.ai/inference/go/openai/v1"
wire_api = "responses"

[model_providers.opencode-go.auth]
command = "C:\\Python314\\python.exe"
args = ["-B", "C:\\Users\\<you>\\.codex\\opencode-go-credential.py"]
timeout_ms = 30000
```

The `openai_base_url` path segment is a caller secret. Provision the credential
helper and the model catalog per machine; do not clone them from this host.

---

## 7. One-command verification

`scripts/verify-token-setup.mjs` checks config sections, executable paths,
package version, `jsconfig.json`, `.serena/` ignore, aging state, the deployed
router's floor support, and optionally both MCP handshakes.

```bash
node scripts/verify-token-setup.mjs --repo <repository> --handshake
```

Expected on a complete Profile A+B machine: **0 failed**. A config-only setup
shows 15 passed. If Serena lives in the desktop registry instead of
`config.toml`, expect one warning about the missing block, but the Serena
handshake must still pass (on this laptop: 13 passed, 1 warning, 0 failed).

Exit code is 1 if a required check fails. Use `--config`, `--router-src` or
`--repo` to point at non-default paths. The script is read-only.

---

## 8. Reproducing the measurements

All commands below make **real provider calls** and consume quota. Run them
only with an explicit budget.

Serena (experiment package):

```powershell
python measure_serena_vs_read.py       # navigation vs whole-file reads
python measure_serena_references.py    # reference hunt with/without jsconfig
python measure_serena_python.py        # Python repository
```

Aging, readback-gated live A/B:

```powershell
node scripts/live-test-aging-readback-gated.mjs --yes `
  --model opencode-go-responses/deepseek-v4.1-flash --payload-kb 200 `
  --min-bytes 196608 --from-state-dir "$HOME\.codex\codex-router-pilot"
```

Desktop-shaped multi-step task:

```powershell
node scripts/live-desktop-multistep.mjs --yes `
  --model opencode-go-responses/deepseek-v4.1-flash `
  --min-bytes 196608 --from-state-dir "$HOME\.codex\codex-router-pilot"
```

A fresh router worktree needs `npm ci` first; without it the run fails with
`ERR_MODULE_NOT_FOUND: undici`.

---

## 9. Lessons learned (symptom -> cause -> fix)

1. **`Cannot find package 'undici'`** - a fresh worktree has no
   `node_modules`; run `npm ci` in the router worktree.
2. **HTTP 401 "caller capability"** - the script called `127.0.0.1:4202`
   directly; use `callerBaseUrl(port, callerSecret)` from `src/caller-auth.mjs`.
3. **`ECONNRESET` / 502 from the upstream** - provider-side reset, not a code
   defect; retry the live run and record the failed attempt.
4. **Serena reference search returns nothing** - a JS repo without
   `jsconfig.json`; add it and restart the project session. No error is raised.
5. **Serena feels slow on the first call** - language-server warm-up takes
   80-110 s; subsequent calls are 1-6 s. Do not judge it on the first call.
6. **Aging state looks disabled** - the state path depends on
   `CODEX_ROUTER_STATE_DIR`; without it the module reads
   `~/.codex/codex-router/`, not `~/.codex/codex-router-pilot/`.
7. **A 192 KiB floor is silently ignored** - the deployed router predates
   `101cb333` and clamps at 32 KiB; deploy the three-file patch and restart.
8. **PowerShell regex probes fail with `Missing type name after '['`** - quote
   escaping, not a router bug; put probes in `.mjs` files instead of long
   `-Command` strings.
9. **`token-optimizer` savings look negative in the 7-day window** - it can
   expand small outputs; use it only for large/repeated reads and measure per
   machine.
10. **No cache is free** - budget the cache-write premium and keep the prefix
    stable; an early rewrite invalidates the suffix.
11. **Aging is model-specific** - completion is the weak point, not
    correctness. Use a control arm; the conditional instruction gave 5/5 with
    one read per turn, while the baseline gave 2/3. If a model stalls, remove it
    from the opt-in list.
12. **`token-optimizer` and Serena are client-side** - they reduce what enters
    the context, but do not assume provider billing savings without checking
    `usage-events.jsonl`.
13. **Do not enable aging globally** - the global default is off; the measured
    win is per-model and only above the cache-aware floor.
14. **MCP changes need a Codex restart** - the handshake probe can pass while
    the running Codex process still has the old tool list.

---

## 10. Per-machine checklist

Copy this block for each machine and fill in the result.

### Profile A - every machine

- [ ] `node --version` >= 22
- [ ] `uv --version` works
- [ ] `uv tool install serena-agent` -> `serena --version` = 2.1.0+
- [ ] `serena init -b LSP`
- [ ] Serena registered in `config.toml` OR the desktop app registry; `codex mcp list --json` and the thread tool catalog confirm it
- [ ] Serena handshake returns 3 tools
- [ ] `token-optimizer` 7.9.0 installed under `~/.codex/tools/token-optimizer`
- [ ] `[mcp_servers.token-optimizer]` + env block added; TOML validates
- [ ] token-optimizer handshake returns 7 tools
- [ ] `jsconfig.json` added to each JS repo; `.serena/` in `.gitignore`
- [ ] Codex restarted
- [ ] `node scripts/verify-token-setup.mjs --repo <repo> --handshake` -> 0 failed

### Profile B - router machines only

- [ ] Router source revision recorded: branch/commit __________________
- [ ] Router `npm ci` completed
- [ ] Aging patch `101cb333` present in the three source files
- [ ] Targeted tests pass (`tool-result-aging-state`, `tool-result-recovery`)
- [ ] Router restarted; `/health` returns `ok:true`
- [ ] `toolResultAgingOptions(<model>)` shows the intended floor
- [ ] Aging enabled only for the measured model(s)
- [ ] Conditional closing instruction in the task prompt
- [ ] One control run + one treatment run recorded
- [ ] Rollback tested (`"enabled": false`)

### Sign-off

Decision 2026-11-28: do **not** install on the other machines yet. The laptop
must run stably for at least a few days first; this table records the deferral,
not an installation. Fill a row only after the machine has passed the checklist.

| Machine | OS | Profile | Date | Serena | token-optimizer | Router/aging | Verified by |
|---|---|---|---|---|---|---|---|
| Andor PC | Windows | A | deferred 2026-11-28 | not installed | not installed | n/a | decision: stability window |
| Mac Studio | macOS | A (pilot) | deferred 2026-11-28 | not installed | not installed | n/a | decision: stability window |
| Boldi MacBook | macOS | A (pilot) | deferred 2026-11-28 | not installed | not installed | n/a | decision: stability window |

### Stability monitoring (laptop, 2026-11-28)

The read-only monitor reports whether the aging pass fired on real traffic and
how far the largest result was from the floor:

```bash
node scripts/aging-usage-report.mjs --since 2026-11-28T15:17:50Z
```

Baseline at 2026-11-28T16:21Z: **474 requests evaluated**, largest result
**71,841 B**, floor **196,608 B**, **0 aging events** in the window; all-time
12 results / 165,573 B saved, last real event 2026-11-27T22:45:52Z. Verdict:
`NO_AGING_EVENT_YET` - the pass is wired in, but production traffic has not yet
produced a result above the 192 KiB floor.

Re-run after long sessions. A result above the floor with `AGING_OBSERVED`
should show the saved bytes, the estimated tokens, and the aged-vs-unaged cache
rate. Do not change production configuration from the monitor.

---

## 11. Rollback

| Component | Rollback |
|---|---|
| Serena | `uv tool uninstall serena-agent`; remove `[mcp_servers.serena]`; delete `<repo>/.serena` |
| token-optimizer | remove `[mcp_servers.token-optimizer]` and its env block; delete `~/.codex/tools/token-optimizer` |
| Aging | set `"enabled": false` in `tool-result-aging.json` (no restart) |
| Router floor patch | restore the three files from the timestamped backup; restart the router |
| Codex config | restore `config.toml.bak-<timestamp>`; restart Codex |

Keep the timestamped backups until the first successful session on each machine.

---

## 12. Known gaps

- Not yet installed on Andor PC, Mac Studio or Boldi MacBook.
- macOS commands are mirrored, not executed on Mac hardware.
- The production router has the floor patch and parses the 192 KiB setting, but
  no production-traffic aging event has been observed since the restart.
- token-optimizer's aggregate saving varies by window and workload; it is not a
  guaranteed per-task win.
- Context Mode remains blocked by the Node version (needs >= 24.15).
- On this laptop (2026-11-28) the `[mcp_servers.serena]` block was removed from
  `config.toml` at 18:12 (the 17:55 backup still had it), while the desktop
  thread still exposed `mcp__serena`. It is **not yet proven** whether this is a
  persistent desktop registry or stale in-memory state: a Codex restart test is
  pending. The verifier now warns instead of failing and checks the default
  executable. Multi-machine audits must check both registries and must restart
  once before trusting the tool catalog.
- The full router test suite still has three environment-dependent failures
  (antigravity onboarding, two stream tests) unrelated to this change; the
  targeted aging/recovery suites are 41/41 and the broader affected suites were
  93/93 at packaging time.

---

## 13. Evidence index

| Artifact | Path |
|---|---|
| Decision report | `REPORT_20261127.md` |
| Run report | `RUN_REPORT.md` |
| Evidence | `EVIDENCE_20261127.md` |
| Status | `STATUS.md` |
| Build log | `BUILD_LOG.md` |
| Serena measurements | `serena-measurement.json`, `serena-references.json`, `serena-measurement-python.json` |
| Aging live logs | `live-final-v3.log`, `live-r7-floor192-200kb.log`, `live-r7-floor192-48kb.log` |
| Desktop acceptance | `desktop-multistep-r8.log` |
| Aging monitor | `scripts/aging-usage-report.mjs` |
| Production router backup | `~/.codex/codex-router-pilot/backup-aging-floor-20261128-1623/` |
| Production router commit | `dac3251d` (local, `codex/openai-api-hybrid`) |
| Portable branch | `codex/token-opt-harness` (aging patch `101cb333`) |