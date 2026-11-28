# Serena + token-optimization setup (portable runbook)

This document is the hand-off for installing the measured setup on another Codex
machine (Windows or macOS). Everything below was executed and verified on Windows
on 2026-11-28; the macOS commands mirror the same steps.

Measured facts this setup is based on (see the experiment evidence package):
- Serena 2.1.0, symbol-level reads save 13–52% of tool-output tokens per task;
  reference hunts are cost-neutral in JS **only with a `jsconfig.json`** and were
  -15% on a Python repository.
- A Serena session costs a fixed ~1,930 tokens (`initial_instructions`) plus a
  one-off language-server warm-up (80–110 s on the first symbol call).
- Without a JS project file, cross-file reference search returns **nothing** and
  does not raise an error.

## 1. Prerequisites

| Tool | Check | Install |
|---|---|---|
| Codex | `codex --version` | already installed on all target machines |
| Node | `node --version` (>= 22) | https://nodejs.org |
| uv | `uv --version` | Windows: `powershell -c "irm https://astral.sh/uv/install.ps1 | iex"` — macOS: `curl -LsSf https://astral.sh/uv/install.sh | sh` |

`uv` also provisions the Python runtime Serena needs (3.11–3.14); no separate
Python install is required.

## 2. Install Serena (both platforms)

```bash
uv tool install serena-agent
serena --version            # expect: Serena 2.1.0 (or newer)
serena init -b LSP          # writes ~/.serena/serena_config.yml
```

Executables land in `~/.local/bin`:
- Windows: `C:\Users\<you>\.local\bin\serena.exe`
- macOS: `/Users/<you>/.local/bin/serena`

If `serena` is not found afterwards, add that directory to `PATH`.

## 3. Register the MCP server in `~/.codex/config.toml`

Back up the file first, then append:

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
- `--project-from-cwd` makes Serena activate the repository Codex starts it in
  (nearest ancestor with `.git` or `.serena/project.yml`). Without it you must
  call `activate_project` first.
- The web dashboard is disabled so no browser window opens.
- Validate before restarting (any TOML parser works):

```bash
python -c "import tomllib,os;d=tomllib.load(open(os.path.expanduser('~/.codex/config.toml'),'rb'));print(d['mcp_servers']['serena']['command'])"
```

- Restart Codex. Startup gets ~10–15 s slower because the server is launched
  eagerly; that is expected.

### Handshake check (no Codex restart needed)

```bash
printf '%s\n' \
 '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}' \
 '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
 '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
 | serena start-mcp-server --context codex --project-from-cwd --enable-web-dashboard false --open-web-dashboard false
```

Expected: a `serverInfo` with `"name":"Serena"` and three tools
(`activate_project`, `initial_instructions`, `serena_repl`) — the `codex` context
uses Serena's REPL interface.

## 4. Per-repository setup

### 4.1 JavaScript / TypeScript repositories: add `jsconfig.json`

Cross-module reference search needs a project file. Without it
`find_referencing_symbols` returns an empty result and no error.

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

Adjust `include`/`exclude` to the repository. Verify with:

```bash
node -e "JSON.parse(require('fs').readFileSync('jsconfig.json','utf8'))" && npm run check
```

### 4.2 Ignore Serena's project state

Append to `.gitignore`:

```
# Serena (LSP/MCP) local project state
.serena/
```

## 5. What to expect (measured)

| Item | Value |
|---|---|
| First symbol call after start | 80–110 s (language-server index), then 1–6 s |
| Session overhead | ~1,930 tokens (`initial_instructions`) |
| Symbol body / module overview | -13% to -53% tool-output tokens |
| Reference hunt, JS **with** jsconfig | 90/90 sites found, +0.9% tokens (parity) |
| Reference hunt, JS **without** jsconfig | 0 sites, silently |
| Python repository (3 tasks) | -18.4% total, references -15.2% |
| Codex start-up | +10–15 s while the MCP server spawns |

Rules of thumb: use Serena for "show me this symbol / this file's symbols"; keep
`rg` for quick reference hunts; never bulk-read files through it.

## 6. Optional: router-side tool-result aging

Only needed on a machine that runs the model router. The live setting lives in
the router state directory (`~/.codex/codex-router-pilot/tool-result-aging.json`):

```json
{"version":1,"enabled":true,"nativeEnabled":false,"retentionTtlDays":7,
 "readbackHintModels":["opencode-go-responses/deepseek-v4.1-flash"],
 "modelMinBytes":{"opencode-go-responses/deepseek-v4.1-flash":196608}}
```

The floor follows the provider's cache-read ratio (break-even = receipt / ratio):

| Provider | Cached-read share of input | Recommended floor |
|---|---|---|
| DeepSeek | ~2% | 192 KiB |
| Anthropic, Qwen explicit | ~10% | 32 KiB (default) |
| Zhipu GLM | ~25% | 16 KiB |
| no caching | 100% | 32 KiB (default) |

Behaviour to know before enabling: the pass protects the **four newest tool
results** (`frontier = 4`) and only rewrites results the model has already acted
on. A short session therefore sees no rewrite at all; savings start from the
fifth tool result. Measured on a real 6-round task: the 317 KB file was replayed
three times before it became eligible, then the model read the archive exactly
once and answered correctly. Long sessions gain; very short ones are unaffected.

Rollback: set `"enabled": false` (the file is read per request, no restart).

## 7. Uninstall / rollback

```bash
uv tool uninstall serena-agent
# remove the [mcp_servers.serena] block from ~/.codex/config.toml
# delete any <repo>/.serena directory you no longer want
```

## 8. Per-machine checklist

1. `uv tool install serena-agent` → `serena --version`
2. `serena init -b LSP`
3. `[mcp_servers.serena]` block added to `~/.codex/config.toml`, TOML validates
4. Handshake probe returns `Serena` + 3 tools
5. `jsconfig.json` committed in each JS repository you want references in
6. `.serena/` in `.gitignore`
7. Codex restarted; first symbol call warm-up accepted
8. (router machines only) aging JSON written and read back
