#!/usr/bin/env node
// Verifies the portable token-optimization setup on a Codex machine.
// No dependencies. Read-only: it never edits config or state.
//
// Usage:
//   node scripts/verify-token-setup.mjs [--repo <path>] [--config <path>]
//                                       [--router-src <path>] [--handshake]
//
// Exit 0 when every required check passes; 1 when a required check fails.
// Warnings describe optional components that are not configured.

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
function valueOf(flag, fallback) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

const home = os.homedir();
const configPath = valueOf("--config", path.join(home, ".codex", "config.toml"));
const repoPath = path.resolve(valueOf("--repo", process.cwd()));
const stateDir = process.env.CODEX_ROUTER_STATE_DIR || path.join(home, ".codex", "codex-router-pilot");
const routerSrc = valueOf("--router-src", path.join(stateDir, "router-src"));
const handshake = has("--handshake");

let passed = 0;
let warnings = 0;
let failed = 0;
const pass = (m) => { passed += 1; console.log(`PASS  ${m}`); };
const warn = (m) => { warnings += 1; console.log(`WARN  ${m}`); };
const fail = (m) => { failed += 1; console.log(`FAIL  ${m}`); };

function readText(p) {
  try { return readFileSync(p, "utf8"); } catch { return null; }
}

function tomlSection(text, name) {
  const lines = text.split(/\r?\n/u);
  const start = lines.findIndex((line) => line.trim() === `[${name}]`);
  if (start < 0) return null;
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*\[/u.test(lines[i])) break;
    body.push(lines[i]);
  }
  return body.join("\n");
}

function tomlString(section, key) {
  if (!section) return null;
  const match = section.match(new RegExp(`^\\s*${key}\\s*=\\s*(['"])(.*?)\\1`, "mu"));
  return match ? match[2] : null;
}

function expandHome(p) {
  if (!p) return p;
  return p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
}

// --- config.toml ---------------------------------------------------------
const config = readText(configPath);
if (!config) {
  fail(`config.toml not found: ${configPath}`);
} else {
  pass(`config.toml readable (${configPath})`);
}

// --- Serena --------------------------------------------------------------
// The Codex desktop app can keep an MCP server in its own registry instead of
// (or in addition to) config.toml. A missing config block is therefore a
// warning, not a failure: check `codex mcp list --json` and the thread tool
// catalog (`mcp__serena`) before concluding that Serena is not installed.
const serenaSection = config ? tomlSection(config, "mcp_servers.serena") : null;
const defaultSerena = process.platform === "win32"
  ? path.join(home, ".local", "bin", "serena.exe")
  : path.join(home, ".local", "bin", "serena");
const serenaCommand = serenaSection
  ? expandHome(tomlString(serenaSection, "command"))
  : (existsSync(defaultSerena) ? defaultSerena : "serena");
if (!serenaSection) {
  warn("[mcp_servers.serena] is not in config.toml; this may be a desktop registry or stale in-memory state. Check `codex mcp list --json` and the thread tool catalog, then restart Codex to verify persistence.");
  if (existsSync(defaultSerena)) pass(`serena executable exists at the default path (${defaultSerena})`);
  else warn("serena executable not found at the default path; only the desktop registry may provide it");
} else {
  pass("[mcp_servers.serena] is present");
  if (!serenaCommand) fail("serena command is missing");
  else if (!existsSync(serenaCommand)) fail(`serena executable not found: ${serenaCommand}`);
  else pass(`serena executable exists (${serenaCommand})`);
  if (!/start-mcp-server/u.test(serenaSection)) fail("serena args do not contain start-mcp-server");
  else if (!/--project-from-cwd/u.test(serenaSection)) warn("serena does not use --project-from-cwd; activate_project will be required");
  else pass("serena uses --project-from-cwd");
}

// --- token-optimizer -----------------------------------------------------
const optimizerSection = config ? tomlSection(config, "mcp_servers.token-optimizer") : null;
const optimizerEnv = config ? tomlSection(config, "mcp_servers.token-optimizer.env") : null;
const optimizerRoot = path.join(home, ".codex", "tools", "token-optimizer");
const optimizerPkg = path.join(optimizerRoot, "node_modules", "@ooples", "token-optimizer-mcp", "package.json");
const optimizerServer = path.join(optimizerRoot, "node_modules", "@ooples", "token-optimizer-mcp", "dist", "server", "index.js");
if (!optimizerSection) {
  fail("[mcp_servers.token-optimizer] is missing from config.toml");
} else {
  pass("[mcp_servers.token-optimizer] is present");
  if (!existsSync(optimizerServer)) fail(`token-optimizer server not found: ${optimizerServer}`);
  else pass(`token-optimizer server exists (${optimizerServer})`);
  const pkg = readText(optimizerPkg);
  if (!pkg) fail("token-optimizer package.json is missing");
  else {
    try {
      const parsed = JSON.parse(pkg);
      if (parsed.version === "7.9.0") pass("token-optimizer version is 7.9.0");
      else warn(`token-optimizer version is ${parsed.version}; the measured baseline was 7.9.0`);
    } catch { fail("token-optimizer package.json is not valid JSON"); }
  }
  if (!optimizerEnv) warn("token-optimizer env block is missing; telemetry/proxy defaults may differ");
  else {
    const profile = tomlString(optimizerEnv, "TOKEN_OPTIMIZER_TOOL_PROFILE");
    if (profile === "files") pass("token-optimizer tool profile is 'files' (7 tools)");
    else warn(`token-optimizer tool profile is ${profile ?? "unset"}; 'files' was the measured profile`);
    if (tomlString(optimizerEnv, "TOKEN_OPTIMIZER_TELEMETRY") === "0") pass("token-optimizer telemetry is disabled");
    else warn("token-optimizer telemetry is not explicitly disabled");
  }
}

// --- per-repository files ------------------------------------------------
const jsconfigPath = path.join(repoPath, "jsconfig.json");
if (!repoPath || !existsSync(repoPath)) {
  warn(`repository path does not exist: ${repoPath}`);
} else if (!existsSync(jsconfigPath)) {
  warn(`jsconfig.json is missing in ${repoPath}; JS reference search will be empty`);
} else {
  try {
    JSON.parse(readText(jsconfigPath));
    pass(`jsconfig.json is valid (${jsconfigPath})`);
  } catch { fail(`jsconfig.json is not valid JSON: ${jsconfigPath}`); }
  const gitignore = readText(path.join(repoPath, ".gitignore")) || "";
  if (/^\s*\.serena\/?\s*$/mu.test(gitignore)) pass(".serena/ is ignored by git");
  else warn(".serena/ is not in .gitignore; Serena state will show as untracked");
}

// --- router-side aging ---------------------------------------------------
const agingPath = process.env.MODEL_ROUTER_TOOL_RESULT_AGING_STATE || path.join(stateDir, "tool-result-aging.json");
const agingText = readText(agingPath);
if (!agingText) {
  warn(`no aging state at ${agingPath} (aging is off by default)`);
} else {
  try {
    const aging = JSON.parse(agingText);
    if (aging.enabled === true) {
      pass(`aging is enabled (${agingPath})`);
      const floors = Object.entries(aging.modelMinBytes || {});
      for (const [model, bytes] of floors) {
        if (bytes > 32768) {
          const source = readText(path.join(routerSrc, "src", "tool-result-aging.mjs")) || "";
          if (source.includes("TOOL_RESULT_AGING_MAX_FLOOR_BYTES")) {
            pass(`${model}: ${bytes} B floor is supported by the deployed router source`);
          } else {
            fail(`${model}: ${bytes} B floor exceeds the deployed router's 32 KiB cap (source not patched)`);
          }
        } else {
          pass(`${model}: ${bytes} B floor`);
        }
      }
    } else {
      pass(`aging state exists and is disabled (${agingPath})`);
    }
  } catch { fail(`aging state is not valid JSON: ${agingPath}`); }
}

// --- optional MCP handshakes --------------------------------------------
function probeMcp({ command, args, env, expectedTools, label }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: repoPath,
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ ok: false, reason: error.message });
      return;
    }
    let buffer = "";
    let tools = [];
    let server = null;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* already gone */ }
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, reason: `timeout after 45 s (${tools.length} tools seen)`, tools, server });
    }, 45000);
    child.on("error", (error) => finish({ ok: false, reason: error.message, tools, server }));
    child.on("exit", (code) => {
      if (!settled && tools.length === 0) finish({ ok: false, reason: `exited with code ${code}`, tools, server });
    });
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.result?.serverInfo) server = message.result.serverInfo;
        if (message.id === 2 && Array.isArray(message.result?.tools)) {
          tools = message.result.tools.map((tool) => tool.name);
          if (tools.length >= expectedTools) {
            finish({ ok: true, tools, server });
          }
        }
      }
    });
    const send = (payload) => { try { child.stdin.write(`${JSON.stringify(payload)}\n`); } catch { /* handled by timeout */ } };
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "verify-token-setup", version: "1" } } });
    setTimeout(() => send({ jsonrpc: "2.0", method: "notifications/initialized" }), 150);
    setTimeout(() => send({ jsonrpc: "2.0", id: 2, method: "tools/list" }), 500);
  });
}

if (handshake) {
  if (serenaSection || existsSync(serenaCommand)) {
    const result = await probeMcp({
      command: serenaCommand,
      args: ["start-mcp-server", "--context", "codex", "--project-from-cwd", "--enable-web-dashboard", "false", "--open-web-dashboard", "false"],
      env: {},
      expectedTools: 3,
      label: "Serena",
    });
    if (result.ok) pass(`Serena handshake: ${result.server?.name ?? "Serena"} ${result.server?.version ?? ""}, tools=${result.tools.join(",")}`);
    else fail(`Serena handshake failed: ${result.reason}`);
  }
  if (optimizerSection && existsSync(optimizerServer)) {
    const result = await probeMcp({
      command: process.execPath,
      args: [optimizerServer],
      env: {
        DO_NOT_TRACK: "1",
        TOKEN_OPTIMIZER_AUTO_INSTALL: "0",
        TOKEN_OPTIMIZER_BEACON: "0",
        TOKEN_OPTIMIZER_CLIENT: "codex",
        TOKEN_OPTIMIZER_PROXY: "0",
        TOKEN_OPTIMIZER_TELEMETRY: "0",
        TOKEN_OPTIMIZER_TOOL_PROFILE: "files",
        TOKEN_OPTIMIZER_UPDATE_CHECK: "0",
        TOKEN_OPTIMIZER_HOME: path.join(optimizerRoot, "state"),
        TOKEN_OPTIMIZER_CACHE_DIR: path.join(optimizerRoot, "state", "cache"),
      },
      expectedTools: 7,
      label: "token-optimizer",
    });
    if (result.ok) pass(`token-optimizer handshake: tools=${result.tools.join(",")}`);
    else fail(`token-optimizer handshake failed: ${result.reason}`);
  }
}

console.log(`\nSummary: ${passed} passed, ${warnings} warnings, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);