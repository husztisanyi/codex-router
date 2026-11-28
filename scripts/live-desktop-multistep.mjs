// Multi-step, Desktop-shaped session through an isolated router copy.
// A real repository file is read by the model as a tool result; the router's
// aging floor decides whether it is replaced by a receipt. Reports rounds,
// archive reads, re-reads and the final answer's correctness.
//
//   node scripts/live-desktop-multistep.mjs --yes \
//     --model opencode-go-responses/deepseek-v4.1-flash \
//     --min-bytes 196608 --from-state-dir <live-state> [--max-rounds 6]
import { spawn, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { callerBaseUrl } from "../src/caller-auth.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const model = flag("--model");
const minBytes = Number(flag("--min-bytes", "196608"));
const maxRounds = Number(flag("--max-rounds", "6"));
const upstreamPort = Number(flag("--upstream-port", "4211"));
const sourceState = flag("--from-state-dir", path.join(os.homedir(), ".codex", "codex-router-pilot"));
const targetFile = flag("--file", "src/router.mjs");
if (!args.includes("--yes")) { console.error("live provider calls; re-run with --yes"); process.exit(2); }
if (!model) { console.error("--model required"); process.exit(2); }

const runState = mkdtempSync(path.join(os.tmpdir(), "desktop-multistep-"));
for (const dir of ["generic-provider-credentials"]) {
  const from = path.join(sourceState, dir);
  if (existsSync(from)) { mkdirSync(path.join(runState, dir), { recursive: true }); for (const f of readdirSync(from)) copyFileSync(path.join(from, f), path.join(runState, dir, f)); }
}
for (const [file, envName] of [["internal-key.txt", "CODEX_ROUTER_INTERNAL_KEY"], ["caller-key.txt", "CODEX_ROUTER_CALLER_KEY"]]) {
  const p = path.join(sourceState, file);
  if (!existsSync(p)) { console.error(`${envName}: missing ${p}`); process.exit(2); }
  writeFileSync(path.join(runState, file === "internal-key.txt" ? "internal-secret" : "caller-secret"), readFileSync(p, "utf8").trim(), { mode: 0o600 });
}
const internalSecret = readFileSync(path.join(runState, "internal-secret"), "utf8").trim();
const callerSecret = readFileSync(path.join(runState, "caller-secret"), "utf8").trim();

const agingState = path.join(runState, "aging-on.json");
writeFileSync(agingState, `${JSON.stringify({ version: 1, enabled: true, readbackHintModels: [model], modelMinBytes: { [model]: minBytes } })}\n`, { mode: 0o600 });

// ------------------------------------------------------------------ capture
const captured = [];
const upstreamBase = `http://127.0.0.1:${upstreamPort}`;
const proxy = http.createServer((request, response) => {
  const chunks = [];
  request.on("data", (c) => chunks.push(c));
  request.on("end", async () => {
    const body = Buffer.concat(chunks);
    captured.push({ bytes: body.length, body: body.toString("utf8") });
    try {
      const target = new URL(request.url, upstreamBase);
      const headers = { ...request.headers, host: `127.0.0.1:${upstreamPort}`, "content-length": String(body.length) };
      const upstream = await fetch(target, { method: request.method, headers, body, redirect: "error" });
      const payload = Buffer.from(await upstream.arrayBuffer());
      const out = { ...Object.fromEntries(upstream.headers) };
      delete out["content-encoding"]; delete out["transfer-encoding"]; delete out["content-length"];
      response.writeHead(upstream.status, out); response.end(payload);
    } catch (error) {
      response.writeHead(502, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: String(error?.message || error) } }));
    }
  });
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const apiPort = proxy.address().port;

const freePort = async () => { const s = net.createServer(); await new Promise((r) => s.listen(0, "127.0.0.1", r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; };
const port = await freePort();
const child = spawn(process.execPath, [path.join(root, "src", "router.mjs")], {
  cwd: root,
  env: { ...process.env, MODEL_ROUTER_STATE_DIR: runState, CODEX_ROUTER_STATE_DIR: runState,
    MODEL_ROUTER_TOOL_RESULT_AGING_STATE: agingState, CODEX_ROUTER_PORT: String(port),
    MODEL_ROUTER_API_PORT: String(apiPort), CODEX_ROUTER_API_PORT: String(apiPort),
    CODEX_ROUTER_INTERNAL_KEY: internalSecret, CODEX_ROUTER_CALLER_KEY: callerSecret, CODEX_ROUTER_QUIET: "1" },
  stdio: ["ignore", "ignore", "pipe"],
});
let errors = "";
child.stderr.on("data", (c) => { errors += c.toString(); });
const base = callerBaseUrl(port, callerSecret);
for (let i = 0; i < 400; i += 1) {
  if (child.exitCode !== null) { console.error("router exited:", errors); process.exit(1); }
  try { if ((await fetch(`${base}/models`)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 50));
}

// ------------------------------------------------------------------ tools
const storeRoot = path.join(runState, "retained-tool-results");
function readerArgs(command, fallbackStore) {
  const handle = /([A-Za-z0-9_-]{40,})/u.exec(command.split("tool-result-read.mjs")[1] || "");
  if (!handle) return null;
  const out = [path.join(root, "src", "tool-result-read.mjs"), handle[1], "--store", fallbackStore];
  const find = /--find\s+['"]([^'"]+)['"]|--find\s+([^\s'"]+)/u.exec(command);
  if (find) out.push("--find", find[1] ?? find[2]);
  const offset = /--offset\s+(\d+)/u.exec(command); if (offset) out.push("--offset", offset[1]);
  const limit = /--limit\s+(\d+)/u.exec(command); if (limit) out.push("--limit", limit[1]);
  if (/--scope-search/u.test(command)) out.push("--scope-search");
  return out;
}
function runTool(command) {
  if (String(command).includes("tool-result-read.mjs")) {
    const argv = readerArgs(command, storeRoot);
    if (!argv) return { kind: "archive-read", text: "reader arguments not understood" };
    try { return { kind: "archive-read", text: execFileSync(process.execPath, argv, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }) }; }
    catch (e) { return { kind: "archive-read", text: `reader failed: ${e.message}` }; }
  }
  if (/router\.mjs/u.test(String(command)) && /(Get-Content|cat |type )/iu.test(String(command))) {
    return { kind: "file-read", text: readFileSync(path.join(root, targetFile), "utf8") };
  }
  try {
    const text = execFileSync("powershell.exe", ["-NoProfile", "-Command", String(command)], { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    return { kind: "shell", text };
  } catch (e) { return { kind: "shell", text: `command failed: ${e.message}` }; }
}

// ------------------------------------------------------------------ session
const TASK = [
  "Két dolgot kérdezök, és a választ egyetlen válaszban várom.",
  "(1) Olvasd be a teljes src/router.mjs fájlt egyetlen paranccsal (Get-Content -Raw), majd állapítsd meg, hányszor szerepel a fájlban a `catch {` szöveg.",
  "(2) A src/tool-result-recovery.mjs fájlból add meg a PROOF_TTL_MS konstans értékét ezredmásodpercben.",
  "A végén pontosan ebben a formában válaszolj: CATCH_COUNT=<szám>; PROOF_TTL_MS=<szám>",
].join(" ");
const tools = [{ type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } } } }];
const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: TASK }] }];

const rounds = [];
let archiveReads = 0, fileReads = 0, finalText = "";
try {
  for (let round = 0; round < maxRounds; round += 1) {
    const before = captured.length;
    const response = await fetch(`${base}/responses`, {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer CODEX_CALLER_SECRET" },
      body: JSON.stringify({ model, stream: false, input, tools }),
    });
    const payload = await response.json();
    if (!response.ok) { console.error("router error", response.status, JSON.stringify(payload).slice(0, 600)); console.error("upstream bodies:", captured.map(c => c.bytes).join(",")); console.error("router stderr tail:", errors.split("\n").slice(-6).join("\n")); break; }
    const upstream = captured.slice(before).reduce((a, c) => a + c.bytes, 0);
    const usage = payload.usage || {};
    const calls = (payload.output || []).filter((i) => i.type === "function_call");
    const texts = (payload.output || []).filter((i) => i.type === "message").map((m) => (m.content || []).map((c) => c.text || "").join("")).join("\n").trim();
    rounds.push({ round: round + 1, upstreamBytes: upstream, upstreamSizes: captured.slice(before).map(c => c.bytes), inputTokens: usage.input_tokens, cachedTokens: usage.input_tokens_details?.cached_tokens, outputTokens: usage.output_tokens, toolCalls: calls.length });
    if (!calls.length) { finalText = texts; break; }
    for (const call of calls) {
      let command = "";
      try { command = JSON.parse(call.arguments || "{}").cmd || ""; } catch { command = ""; }
      input.push({ type: "function_call", call_id: call.call_id, name: "exec_command", arguments: call.arguments || "{}" });
      const result = runTool(command);
      if (result.kind === "archive-read") archiveReads += 1;
      if (result.kind === "file-read") fileReads += 1;
      input.push({ type: "function_call_output", call_id: call.call_id, output: result.text });
      rounds[rounds.length - 1][`tool_${result.kind}`] = (rounds[rounds.length - 1][`tool_${result.kind}`] || 0) + 1;
      rounds[rounds.length - 1].command = command.slice(0, 160);
    }
  }
} finally {
  child.kill("SIGTERM");
  await new Promise((r) => proxy.close(r));
}
const truthCount = (readFileSync(path.join(root, "src", "router.mjs"), "utf8").match(/catch \{/gu) || []).length;
const answer = /CATCH_COUNT\s*=\s*(\d+)\s*;\s*PROOF_TTL_MS\s*=\s*(\d+)/u.exec(finalText);
const report = {
  evidence: "multi-step Desktop-shaped session, real repository file",
  model, minBytes, rounds: rounds.length, archiveReads, fileReads,
  correct: Boolean(answer) && Number(answer[1]) === truthCount && Number(answer[2]) === 1800000,
  truth: { catchCount: truthCount, proofTtlMs: 1800000 },
  answer: finalText.slice(0, 400), detail: rounds,
};
console.log(JSON.stringify(report, null, 2));
