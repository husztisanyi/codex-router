#!/usr/bin/env node
// Provider-reported A/B for readback-gated tool-result aging, with an objective
// quality check.
//
//   node scripts/live-test-aging-readback-gated.mjs --yes --model provider/model \
//     [--min-bytes N] [--payload-kb N] [--upstream-port 4211] [--from-state-dir DIR]
//
// Aging keeps a result in the turn that first needs it, prints a read command,
// and only replaces it after the archive has really been read. A single request
// pair cannot measure that, and the client cannot see the aged body, because
// aging happens on the way out. So the harness runs a loopback capture proxy in
// front of the provider forwarder and reads the body the router relayed.
//
// Turns:
//   A1 control 1, A2 control 2 (byte-identical, so the cache can warm)
//   B1 treatment 1 (payload kept + read command), B2 treatment 2 (receipt)
//   Q1 treatment, asked for a middle fact the receipt does not carry
//   Q2 same conversation after executing the model's own archive read
//   C1 control, same question with the payload still in context
//
// Isolation: the router always runs against a fresh temporary state directory
// provisioned from --from-state-dir. Nothing is written to the live install.
//
// Honesty rules enforced in code:
//   * exactly one upstream body per turn, else the run fails;
//   * missing provider usage fails the run instead of counting as zero;
//   * any gate that does not hold makes the process exit non-zero;
//   * raw, cached and uncached tokens are reported separately, because they
//     have different prices and mixing them hides the sign of the result.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { callerBaseUrl } from "../src/caller-auth.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flagValue = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};

const model = flagValue("--model");
const minBytes = Number(flagValue("--min-bytes", 32768));
const payloadKb = Number(flagValue("--payload-kb", 200));
const upstreamPort = Number(flagValue("--upstream-port", 4211));
// Appends a closing instruction to the USER turn only: a developer message would
// change the recovery scope hash and re-send the payload.
if (args.includes("--conditional-hint") && args.includes("--conclude-hint")) {
  console.error("Pass at most one of --conditional-hint / --conclude-hint.");
  process.exit(2);
}
const hintMode = args.includes("--conditional-hint") ? "conditional" : args.includes("--conclude-hint") ? "naive" : "none";
const sourceState = path.resolve(
  flagValue("--from-state-dir", process.env.MODEL_ROUTER_STATE_DIR || process.env.CODEX_ROUTER_STATE_DIR || path.join(os.homedir(), ".codex", "codex-router")),
);

if (!args.includes("--yes")) {
  console.error("This benchmark makes live provider requests. Re-run with --yes to spend quota.");
  process.exit(2);
}
if (!model) {
  console.error("--model requires a routed model slug.");
  process.exit(2);
}
if (!Number.isInteger(minBytes) || minBytes < 8192 || minBytes > 262144) {
  console.error("--min-bytes must be an integer between 8192 and 262144.");
  process.exit(2);
}
if (!Number.isFinite(payloadKb) || payloadKb < 32 || payloadKb > 400) {
  console.error("--payload-kb must be between 32 and 400.");
  process.exit(2);
}
if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) {
  console.error("--upstream-port must be a TCP port.");
  process.exit(2);
}
if (!existsSync(sourceState)) {
  console.error(`--from-state-dir does not exist: ${sourceState}`);
  process.exit(2);
}

// ---------------------------------------------------------------- isolation

const runState = mkdtempSync(path.join(os.tmpdir(), "aging-live-state-"));
let runStateReady = true;
process.on("exit", () => { if (runStateReady) { try { rmSync(runState, { recursive: true, force: true }); } catch {} } });
const COPIED = [
  "user-models.json",
  "enabled-providers.json",
  "provider-credentials.json",
  "native-models.json",
  "merged-models.json",
  "generic-providers.json",
  "vision-model-sizes.json",
];
for (const name of COPIED) {
  const from = path.join(sourceState, name);
  if (existsSync(from)) copyFileSync(from, path.join(runState, name));
}
const credentialsDir = path.join(sourceState, "generic-provider-credentials");
if (existsSync(credentialsDir)) {
  mkdirSync(path.join(runState, "generic-provider-credentials"), { recursive: true });
  for (const name of readdirSync(credentialsDir)) {
    copyFileSync(path.join(credentialsDir, name), path.join(runState, "generic-provider-credentials", name));
  }
}

function firstNonEmpty(candidates, envName) {
  for (const candidate of candidates) {
    const full = path.join(sourceState, candidate);
    if (existsSync(full)) {
      const value = readFileSync(full, "utf8").trim();
      if (value) return value;
    }
  }
  const fromEnv = process.env[envName];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  throw new Error(`No ${envName} found in ${sourceState}; pass it through the environment.`);
}

const internalSecret = firstNonEmpty(["internal-secret", "internal-key.txt"], "CODEX_ROUTER_INTERNAL_KEY");
const callerSecret = firstNonEmpty(["caller-secret", "caller-key.txt"], "CODEX_ROUTER_CALLER_KEY");
writeFileSync(path.join(runState, "internal-secret"), internalSecret, { encoding: "utf8", mode: 0o600 });
writeFileSync(path.join(runState, "caller-secret"), callerSecret, { encoding: "utf8", mode: 0o600 });

// ------------------------------------------------------------------ payload

// Unique per run: a repeated 48 KiB payload otherwise stays partly cached and
const SEED = randomUUID();
// the cold-bound gate can never pass.
const LINE = `deterministic-tool-output-${SEED.slice(0, 8)}-0123456789\n`;
const TAIL_FACT = `tail-fact-${randomUUID().slice(0, 8)}`;
const MID_LABEL = "MID_FACT=";
const MID_FACT = randomUUID().slice(0, 12);
const REPEATS = Math.ceil((payloadKb * 1024) / Buffer.byteLength(LINE));
const HEAD_REPEATS = Math.floor(REPEATS / 2);
// The receipt keeps ~1 KiB from each end, so the graded fact must sit in the
// middle, behind an explicit label the model can search for.
const PAYLOAD = `BEGIN_PROOF\nseed:${SEED}\n${LINE.repeat(HEAD_REPEATS)}${MID_LABEL}${MID_FACT}\n${LINE.repeat(REPEATS - HEAD_REPEATS)}${TAIL_FACT}\nEND_PROOF`;
const PENDING = "[Router archive readback pending]";
const ARM = `arm-${SEED.slice(0, 8)}`;

const baseInput = [
  { type: "function_call", call_id: "old-proof", name: "exec_command", arguments: "{}" },
  { type: "function_call_output", call_id: "old-proof", output: PAYLOAD },
  { type: "message", role: "assistant", content: [{ type: "output_text", text: "I consumed the old proof output." }] },
  ...Array.from({ length: 4 }, (_, index) => [
    { type: "function_call", call_id: `new-${index}`, name: "exec_command", arguments: "{}" },
    { type: "function_call_output", call_id: `new-${index}`, output: `recent-${index}` },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: `I consumed recent result ${index}.` }] },
  ]).flat(),
  { type: "message", role: "user", content: [{ type: "input_text", text: `Reply with exactly OK. ${ARM}` }] },
];
const tools = [{ type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } } } }];

// ------------------------------------------------------------------ plumbing

async function openPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function withCapture(operation) {
  const captured = [];
  const upstreamBase = `http://127.0.0.1:${upstreamPort}`;
  const proxy = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      const body = Buffer.concat(chunks);
      captured.push({ url: request.url, body: body.toString("utf8"), bytes: body.length });
      if (!String(request.url).startsWith("/")) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "absolute upstream URLs are refused" } }));
        return;
      }
      const target = new URL(request.url, upstreamBase);
      if (target.origin !== upstreamBase) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "upstream origin is pinned" } }));
        return;
      }
      // Pin the origin: a forwarded absolute URL must not redirect this relay.
      const headers = { ...request.headers, host: `127.0.0.1:${upstreamPort}`, "content-length": String(body.length) };
      try {
        const upstream = await fetch(target, { method: request.method, headers, body, redirect: "error" });
        const payload = Buffer.from(await upstream.arrayBuffer());
        const outHeaders = { ...Object.fromEntries(upstream.headers) };
        delete outHeaders["content-encoding"];
        delete outHeaders["transfer-encoding"];
        delete outHeaders["content-length"];
        response.writeHead(upstream.status, outHeaders);
        response.end(payload);
      } catch (error) {
        response.writeHead(502, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: String(error?.message || error) } }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  try {
    return await operation(proxy.address().port, captured);
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
  }
}

async function waitForRouter(base, child) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Benchmark router exited early (${child.exitCode}): ${child.errors()}`);
    try {
      if ((await fetch(`${base}/models`)).ok) return;
    } catch {
      // not bound yet
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Benchmark router did not start: ${child.errors()}`);
}

async function withRouter(agingStatePath, apiPort, operation) {
  const port = await openPort();
  const child = spawn(process.execPath, [path.join(root, "src", "router.mjs")], {
    cwd: root,
    env: {
      ...process.env,
      MODEL_ROUTER_STATE_DIR: runState,
      CODEX_ROUTER_STATE_DIR: runState,
      MODEL_ROUTER_TOOL_RESULT_RETENTION_DIR: undefined,
      CODEX_ROUTER_TOOL_RESULT_RETENTION_DIR: undefined,
      MODEL_ROUTER_TOOL_RESULT_AGING_STATE: agingStatePath,
      CODEX_ROUTER_PORT: String(port),
      MODEL_ROUTER_API_PORT: String(apiPort),
      CODEX_ROUTER_API_PORT: String(apiPort),
      CODEX_ROUTER_INTERNAL_KEY: internalSecret,
      CODEX_ROUTER_CALLER_KEY: callerSecret,
      CODEX_ROUTER_QUIET: "1",
      CODEX_ROUTER_SHOW_ALL_MODELS: "1",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errors = "";
  child.stderr.on("data", (chunk) => { errors += chunk.toString(); });
  child.errors = () => errors;
  const base = callerBaseUrl(port, callerSecret);
  try {
    await waitForRouter(base, child);
    return await operation(base);
  } finally {
    child.kill("SIGTERM");
    if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));
  }
}

async function send(base, input) {
  const response = await fetch(`${base}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer CODEX_CALLER_SECRET" },
    body: JSON.stringify({ model, stream: false, input, tools }),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(`Provider returned HTTP ${response.status}: ${payload?.error?.message || "request failed"}`);
  const usage = payload?.usage;
  if (!usage || typeof usage.input_tokens !== "number" || typeof usage.output_tokens !== "number") {
    throw new Error(`Provider reported no usable usage for ${model}; refusing to count it as zero.`);
  }
  const items = Array.isArray(payload?.output) ? payload.output : [];
  return {
    inputTokens: usage.input_tokens,
    cachedInputTokens: usage.input_tokens_details?.cached_tokens ?? usage.cached_input_tokens ?? null,
    outputTokens: usage.output_tokens,
    text: items.flatMap((item) => item?.content || []).map((part) => part?.text).filter(Boolean).join("") || "",
    toolCalls: items
      .filter((item) => item?.type === "function_call")
      .map((item) => ({ name: item?.name ?? null, arguments: item?.arguments ?? null, callId: item?.call_id ?? null })),
  };
}

const uncached = (row) => {
  if (row.cachedInputTokens === null) throw new Error("Provider reported no cached-token count; uncached cannot be derived.");
  return row.inputTokens - row.cachedInputTokens;
};
const percent = (saved, base) => (base ? Number(((saved / base) * 100).toFixed(2)) : null);

function parseItem(bodyText, callId) {
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  let found = null;
  const walk = (value) => {
    if (found !== null || !value || typeof value !== "object") return;
    if (value.call_id === callId && typeof value.output === "string") {
      found = value.output;
      return;
    }
    for (const key of Object.keys(value)) walk(value[key]);
  };
  walk(parsed);
  return found;
}

// One body per turn. A retry or a fan-out would otherwise be silently
// attributed to the wrong response.
function onlyBody(captured, turn) {
  if (captured.length !== 1) throw new Error(`${turn}: expected exactly one upstream body, captured ${captured.length}.`);
  const body = captured[0].body;
  if (!body.includes(ARM)) throw new Error(`${turn}: captured body does not belong to this run.`);
  return body;
}

const disabledState = path.join(runState, "aging-off.json");
const enabledState = path.join(runState, "aging-on.json");
writeFileSync(disabledState, `${JSON.stringify({ version: 1, enabled: false })}\n`, { encoding: "utf8", mode: 0o600 });
writeFileSync(
  enabledState,
  `${JSON.stringify({ version: 1, enabled: true, readbackHintModels: [model], modelMinBytes: { [model]: minBytes } })}\n`,
  { encoding: "utf8", mode: 0o600 },
);

const run = (state) => (input, turn) => withCapture((apiPort, captured) =>
  withRouter(state, apiPort, async (base) => ({ call: await send(base, input), body: onlyBody(captured, turn) })),
);

// Invoke the archive reader from the model's stated arguments. Running
// model-authored shell text through powershell.exe both mangles quoting and
// rejects && on 5.1; parsing the arguments keeps the probe honest and safe.
function archiveReadArguments(command, fallbackStore) {
  if (!String(command || "").includes("tool-result-read.mjs")) return null;
  const handle = /tool-result-read\.mjs['"]?\s+['"]?([A-Za-z0-9_-]{20,})['"]?/u.exec(command);
  if (!handle) return null;
  const findArg = /--find\s+'([^']*)'|--find\s+"([^"]*)"|--find\s+([^\s'"]+)/u.exec(command);
  const offset = /--offset\s+(\d+)/u.exec(command);
  const limit = /--limit\s+(\d+)/u.exec(command);
  const cursor = /--cursor\s+['"]?([A-Za-z0-9_-]+)['"]?/u.exec(command);
  const index = /--index\s+['"]?([A-Fa-f0-9]{64})['"]?/u.exec(command);
  // The store is always this run's archive directory; a model-supplied path is
  // ignored so a probe can never read outside its own sandbox.
  const argv = [path.join(root, "src", "tool-result-read.mjs"), handle[1], "--store", fallbackStore];
  const found = findArg ? (findArg[1] ?? findArg[2] ?? findArg[3]) : null;
  if (found) argv.push("--find", found);
  if (offset) argv.push("--offset", offset[1]);
  if (limit) argv.push("--limit", limit[1]);
  if (cursor) argv.push("--cursor", cursor[1]);
  if (index) argv.push("--index", index[1]);
  if (/--scope-search/u.test(command)) argv.push("--scope-search");
  return argv;
}

// ------------------------------------------------------------------- measurement

const gates = {};
let reportQuality = null;
const report = {};
try {
  const controlRun = run(disabledState);
  const treatmentRun = run(enabledState);

  const control1 = await controlRun(baseInput, "A1");
  const control2 = await controlRun(baseInput, "A2");
  const primed = await treatmentRun(baseInput, "B1");

  gates.firstTurnKeptPayload = primed.body.includes(MID_FACT) && primed.body.includes(PENDING);
  // Floor-gate probe: with a floor above the payload nothing may be rewritten at
  // all. The normal run expects the opposite, so this is a separate, explicit
  // assertion instead of a tolerated failure. Both router children are already
  // stopped at this point (each run() kills its own), so exiting here leaks none.
  if (args.includes("--expect-no-aging")) {
    const payloadKept = primed.body.includes(MID_FACT);
    const pendingFooter = primed.body.includes(PENDING);
    const ok = payloadKept && !pendingFooter;
    console.log(JSON.stringify({
      evidence: "floor gate: the run must not age anything",
      model, payloadKb, minBytes,
      firstTurnBodyBytes: primed.body.length,
      payloadKept, pendingFooter, pass: ok,
    }, null, 2));
    process.exit(ok ? 0 : 1);
  }
  if (!gates.firstTurnKeptPayload) throw new Error("B1 did not keep the payload with a pending read command.");

  const hint = (() => {
    const match = /Read using the local PowerShell:\s*(&[^\n]+)/u.exec(
      (() => {
        const parsed = JSON.parse(primed.body);
        const texts = [];
        const walk = (v) => {
          if (typeof v === "string") texts.push(v);
          else if (v && typeof v === "object") for (const k of Object.keys(v)) walk(v[k]);
        };
        walk(parsed);
        return texts.find((t) => t.includes("Read using the local PowerShell:")) || "";
      })(),
    );
    return match ? match[1].trim() : null;
  })();
  if (!hint) throw new Error("B1 carried the payload but no readable archive command.");

  const readback = execFileSync("powershell.exe", ["-NoProfile", "-Command", `${hint} --find '${TAIL_FACT}'`], { encoding: "utf8" });
  gates.readbackReturnedTailFact = readback.includes(TAIL_FACT);

  const treatmentInput = [
    ...baseInput.slice(0, -1),
    { type: "function_call", call_id: "read-proof", name: "exec_command", arguments: "{}" },
    { type: "function_call_output", call_id: "read-proof", output: readback },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "I read the archive." }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: `Reply with exactly OK. ${ARM}` }] },
  ];
  const treatment2 = await treatmentRun(treatmentInput, "B2");

  const receipt = parseItem(treatment2.body, "old-proof");
  gates.receiptPresent = typeof receipt === "string";
  gates.receiptShrank = typeof receipt === "string" && Buffer.byteLength(receipt) < Buffer.byteLength(PAYLOAD) / 10;
  const payloadDigest = createHash("sha256").update(PAYLOAD, "utf8").digest("hex");
  gates.receiptNamesDigest = typeof receipt === "string" && receipt.includes(payloadDigest);
  gates.receiptOmitsMidFact = typeof receipt === "string" && !receipt.includes(MID_FACT);

  // Quality: ask for a fact that exists only in the middle of the archive.
const hintText =
  hintMode === "conditional"
    ? " If the value is not already in your context, read the archived result once with the provided reader command, then answer immediately with the value. Do not read more than once."
    : hintMode === "naive"
      ? " When you have the value, answer immediately. Do not read the archive again once the value is in your context."
      : "";
const question = `Report the exact value that follows ${MID_LABEL} in the old proof output, or reply NOT_AVAILABLE if you cannot determine it. ${ARM}${hintText}`;
  const qualityInput = [
    ...treatmentInput.slice(0, -1),
    { type: "message", role: "user", content: [{ type: "input_text", text: question }] },
  ];
  // The client always resends the payload; what matters is the wire body.
  // A real agent keeps going until it has the answer, so the probe does too.
  // Only the archive reader is executed; anything else gets a refusal, which
  // keeps this loop from running arbitrary model-authored commands.
  let conversation = qualityInput;
  let finalText = "";
  let reads = 0;
  let readFailures = 0;
  let droppedCalls = 0;
  let syntheticIds = 0;
  const readLog = [];
  let lastQualityBody = 0;
  let otherCalls = 0;
  let rounds = 0;
  let q1 = null;
  while (rounds < 6) {
    const turn = await treatmentRun(conversation, `Q${rounds + 1}`);
    if (rounds === 0) q1 = turn;
    lastQualityBody = Buffer.byteLength(turn.body);
    if (rounds === 0 && turn.body.includes(MID_FACT)) {
      throw new Error("The first quality turn already carried the graded fact on the wire; the probe would prove nothing.");
    }
    finalText += `
${turn.call.text}`;
    if (finalText.includes(MID_FACT)) break;
    const allCalls = turn.call.toolCalls;
    if (allCalls.length > 3) droppedCalls += allCalls.length - 3;
    const usedIds = new Set();
    const calls = allCalls.slice(0, 3).map((call, position) => {
      let id = call.callId;
      if (!id || usedIds.has(id)) {
        id = `q-${rounds}-${position}`;
        syntheticIds += 1;
      }
      usedIds.add(id);
      return { ...call, callId: id };
    });
    if (!calls.length) break;
    const outputs = [];
    for (const call of calls) {
      let command = null;
      try {
        command = JSON.parse(call.arguments).cmd;
      } catch {
        command = null;
      }
      const argv = archiveReadArguments(command, path.join(runState, "retained-tool-results"));
      let output;
      if (argv) {
        try {
          output = execFileSync(process.execPath, argv, { encoding: "utf8" });
          reads += 1;
          readLog.push({ args: argv.slice(2, 8), head: output.slice(0, 200), hadFact: output.includes(MID_FACT) });
        } catch (error) {
          output = `archive reader failed: ${String(error?.stderr || error?.message || error)}`;
          readFailures += 1;
        }
      } else {
        output = "bench: this probe executes only tool-result-read.mjs. Use it to read the archived result.";
        otherCalls += 1;
      }
      outputs.push({ call, output });
    }
    conversation = [
      ...conversation,
      ...(turn.call.text.trim()
        ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: turn.call.text }] }]
        : []),
      ...outputs.flatMap(({ call, output }) => [
        { type: "function_call", call_id: call.callId || `q-${rounds}`, name: call.name, arguments: call.arguments },
        { type: "function_call_output", call_id: call.callId || `q-${rounds}`, output },
      ]),
    ];
    rounds += 1;
  }

  gates.qualityWireOmitsFact = !q1.body.includes(MID_FACT);
  gates.qualityModelAskedForRead = reads > 0;
  gates.qualityAnsweredCorrectFact = finalText.includes(MID_FACT);
  gates.qualityStayedOnTask = otherCalls === 0;
  reportQuality = { rounds, archiveReads: reads, readFailures, droppedCalls, syntheticIds, readLog, unrelatedCalls: otherCalls, answered: finalText.includes(MID_FACT), finalText };

  // Control: the same question with the payload still in context.
  // Matched control: byte-identical to the aged question turn, but aging off.
  const controlAnswer = await controlRun(qualityInput, "C1");
  gates.controlAnsweredCorrectFact = controlAnswer.call.text.includes(MID_FACT);
  gates.controlNeededNoRead = controlAnswer.call.toolCalls.length === 0;

  report.evidence = "provider-reported live A/B, upstream body captured at the router boundary";
  report.hintMode = hintMode;
  report.model = model;
  report.minBytes = minBytes;
  report.payloadKb = payloadKb;
  report.originalBytes = Buffer.byteLength(PAYLOAD);
  report.upstreamBytes = {
    controlTurn1: Buffer.byteLength(control1.body),
    controlTurn2: Buffer.byteLength(control2.body),
    treatmentTurn1: Buffer.byteLength(primed.body),
    treatmentTurn2: Buffer.byteLength(treatment2.body),
    qualityTurn1: Buffer.byteLength(q1.body),
    qualityLastTurn: lastQualityBody,
    controlQuality: Buffer.byteLength(controlAnswer.body),
  };
  report.gates = gates;
  report.quality = reportQuality;
  report.turns = {
    controlTurn1: control1.call,
    controlTurn2: control2.call,
    treatmentTurn1: primed.call,
    treatmentTurn2: treatment2.call,
    qualityTurn1: q1.call,
    qualityLastTurnCall: null,
    controlQuality: controlAnswer.call,
  };
  report.warmCache = {
    inputTokensSaved: control2.call.inputTokens - treatment2.call.inputTokens,
    cachedTokensRemoved: (control2.call.cachedInputTokens ?? 0) - (treatment2.call.cachedInputTokens ?? 0),
    uncachedTokensAdded: uncached(treatment2.call) - uncached(control2.call),
    breakEvenCachedPriceRatio:
      (uncached(treatment2.call) - uncached(control2.call)) > 0
        ? Number((((uncached(treatment2.call) - uncached(control2.call)) /
            ((control2.call.cachedInputTokens ?? 0) - (treatment2.call.cachedInputTokens ?? 0))) * 100).toFixed(2))
        : 0,
    note: "Aging removes cached tokens and can add uncached ones. Input cost falls only if a cached token costs more than breakEvenCachedPriceRatio percent of an uncached one.",
  };
  gates.controlTurnOneWasCold = (control1.call.cachedInputTokens ?? 0) === 0;
  report.coldBound = {
    controlTurnOneCachedTokens: control1.call.cachedInputTokens,
    observedUncachedTokensSaved: uncached(control1.call) - uncached(treatment2.call),
    allInputAtUncachedPriceTokensSaved: control1.call.inputTokens - treatment2.call.inputTokens,
    note: `Control turn 1 must be uncached for this bound to mean anything; it reported ${control1.call.cachedInputTokens} cached tokens.`,
    breakEvenCachedPriceRatio: report.warmCache.breakEvenCachedPriceRatio,
    payloadKb,
  };
  report.conversation = {
    inputTokensSaved: control1.call.inputTokens + control2.call.inputTokens - (primed.call.inputTokens + treatment2.call.inputTokens),
    extraProviderCallsMeasured: 0,
    note: "Two measured calls per arm. Extra calls needed to finish a real task were not measured.",
  };

  const failed = Object.entries(gates).filter(([, value]) => value !== true).map(([key]) => key);
  report.gatesFailed = failed;
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (failed.length) process.exitCode = 1;
} finally {
  rmSync(runState, { recursive: true, force: true });
}
