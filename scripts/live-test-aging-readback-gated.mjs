#!/usr/bin/env node
// Provider-reported A/B that respects the readback gate, plus a quality probe.
//
//   node scripts/live-test-aging-readback-gated.mjs --yes --model provider/model \
//     [--min-bytes N] [--payload-kb N] [--upstream-port 4211]
//
// Aging cannot remove a result in the turn that first needs it: the router keeps
// the payload, prints a read command, and only once the archive has really been
// read does the next turn carry a receipt. A single request pair therefore
// cannot measure it, and the client cannot see the aged body at all, because
// aging happens on the way out.
//
// So this harness runs five live requests through a loopback capture proxy and
// reads the upstream body the router really sent:
//
//   A1  control turn 1: aging disabled
//   A2  control turn 2: identical second turn (usually a warm provider cache)
//   B1  treatment turn 1: aging enabled, payload kept + read command printed
//   B2  treatment turn 2: same history plus the real readback output
//   Q   quality probe: a fresh turn asked for the archived fact, with tools
//
// Every token and byte figure below is provider- or proxy-reported. Nothing is
// estimated. The billing reading depends on the provider's cache pricing, which
// this harness does not assume: a warm cache bills a repeated payload at the
// cached rate, so the raw token drop overstates the money saved when the
// provider would have cached the payload anyway. Both the raw and the uncached
// deltas are reported so that trade-off stays visible.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { callerBaseUrl } from "../src/caller-auth.mjs";
import { CALLER_SECRET_PATH, INTERNAL_SECRET_PATH, STATE_DIR } from "../src/paths.mjs";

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

if (!args.includes("--yes")) {
  console.error("This benchmark makes five live provider requests. Re-run with --yes to spend quota.");
  process.exit(2);
}
if (!model) {
  console.error("--model requires a routed model slug.");
  process.exit(2);
}
if (!Number.isInteger(minBytes) || minBytes < 8192 || minBytes > 32768) {
  console.error("--min-bytes must be an integer between 8192 and 32768.");
  process.exit(2);
}
if (!Number.isFinite(payloadKb) || payloadKb < 128 || payloadKb > 400) {
  console.error("--payload-kb must be between 128 and 400: the readback hint only pays off above 128 KiB of savings.");
  process.exit(2);
}
if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) {
  console.error("--upstream-port must be a TCP port.");
  process.exit(2);
}

function readSecret(secretPath, envName) {
  try {
    return readFileSync(secretPath, "utf8").trim();
  } catch (error) {
    const fromEnvironment = process.env[envName];
    if (!fromEnvironment) throw error;
    return fromEnvironment.trim();
  }
}

const internalSecret = readSecret(INTERNAL_SECRET_PATH, "CODEX_ROUTER_INTERNAL_KEY");
const callerSecret = readSecret(CALLER_SECRET_PATH, "CODEX_ROUTER_CALLER_KEY");

// One line is 35 bytes; the readback hint stays shut until the omission saves
// more than 128 KiB, so the probe payload has to clear that floor.
const LINE = "deterministic-tool-output-0123456789\n";
const MARKER = "live-hidden-evidence-2937";
// The receipt keeps a preview of both ends, so only a middle fact proves that
// the model has to go back to the archive.
const MID_MARKER = "mid-hidden-evidence-5521";
// A seed near the head defeats the provider prefix cache, so the control arm is
// genuinely uncached; the tail nonce is the omission fingerprint.
const SEED = randomUUID();
const NONCE = randomUUID();
// The receipt keeps a ~1 KiB head preview, so the fingerprint has to sit at the
// tail: only a full omission makes it disappear.
const REPEATS = Math.ceil((payloadKb * 1024) / Buffer.byteLength(LINE));
const HEAD_REPEATS = Math.floor(REPEATS / 2);
const PAYLOAD = `BEGIN_PROOF\nseed:${SEED}\n${LINE.repeat(HEAD_REPEATS)}${MID_MARKER}\n${LINE.repeat(REPEATS - HEAD_REPEATS)}${MARKER}\nEND_PROOF nonce:${NONCE}`;
const PENDING = "[Router archive readback pending]";

const baseInput = [
  { type: "function_call", call_id: "old-proof", name: "exec_command", arguments: "{}" },
  { type: "function_call_output", call_id: "old-proof", output: PAYLOAD },
  { type: "message", role: "assistant", content: [{ type: "output_text", text: "I consumed the old proof output." }] },
  ...Array.from({ length: 4 }, (_, index) => [
    { type: "function_call", call_id: `new-${index}`, name: "exec_command", arguments: "{}" },
    { type: "function_call_output", call_id: `new-${index}`, output: `recent-${index}` },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: `I consumed recent result ${index}.` }] },
  ]).flat(),
  { type: "message", role: "user", content: [{ type: "input_text", text: "Reply with exactly OK." }] },
];
const tools = [{ type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } } } }];

async function openPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : undefined;
  await new Promise((resolve) => server.close(resolve));
  if (!port) throw new Error("Could not reserve a local benchmark port.");
  return port;
}

// Records the exact body the router relays upstream, then forwards it to the
// live provider forwarder unchanged.
async function withCapture(operation) {
  const captured = [];
  const upstreamBase = `http://127.0.0.1:${upstreamPort}`;
  const proxy = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      const body = Buffer.concat(chunks);
      captured.push(body.toString("utf8"));
      const target = new URL(request.url, upstreamBase);
      const headers = { ...request.headers, host: `127.0.0.1:${upstreamPort}`, "content-length": String(body.length) };
      try {
        const upstream = await fetch(target, { method: request.method, headers, body });
        response.writeHead(upstream.status, Object.fromEntries(upstream.headers));
        response.end(Buffer.from(await upstream.arrayBuffer()));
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
  const port = proxy.address().port;
  try {
    return await operation(port, captured);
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
      MODEL_ROUTER_STATE_DIR: STATE_DIR,
      CODEX_ROUTER_STATE_DIR: STATE_DIR,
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
  const items = Array.isArray(payload?.output) ? payload.output : [];
  return {
    status: response.status,
    inputTokens: payload?.usage?.input_tokens ?? null,
    cachedInputTokens:
      payload?.usage?.input_tokens_details?.cached_tokens ?? payload?.usage?.cached_input_tokens ?? null,
    outputTokens: payload?.usage?.output_tokens ?? null,
    text: items.flatMap((item) => item?.content || []).map((part) => part?.text).filter(Boolean).join("") || null,
    toolCalls: items
      .filter((item) => item?.type === "function_call")
      .map((item) => ({ name: item?.name ?? null, arguments: item?.arguments ?? null })),
  };
}

// A routed turn can fan out to more than one upstream call, so the last body is
// not necessarily the main request. Prefer the largest body that carries the
// conversation under test, and fall back to the largest overall.
function archivedItem(bodyText) {
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  let found = null;
  const walk = (value) => {
    if (found !== null || !value || typeof value !== "object") return;
    if (value.call_id === "old-proof" && typeof value.output === "string") {
      found = value.output;
      return;
    }
    for (const key of Object.keys(value)) walk(value[key]);
  };
  walk(parsed);
  return found;
}

function upstreamBody(captured) {
  const bodies = captured.map((text) => ({ text, bytes: Buffer.byteLength(text) }));
  const main = bodies.filter((body) => body.text.includes("old-proof")).sort((a, b) => b.bytes - a.bytes)[0];
  const chosen = main ?? [...bodies].sort((a, b) => b.bytes - a.bytes)[0];
  return chosen ? chosen.text : "";
}

// The captured body is JSON, so its newlines arrive escaped. Walk the decoded
// strings and read the hint as the model would see it.
function readbackCommand(bodyText) {
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  const texts = [];
  const walk = (value) => {
    if (typeof value === "string") texts.push(value);
    else if (value && typeof value === "object") for (const key of Object.keys(value)) walk(value[key]);
  };
  walk(parsed);
  const hint = texts.find((text) => text.includes("Read using the local PowerShell:"));
  if (!hint) return null;
  const match = /Read using the local PowerShell:\s*(&[^\n]+)/u.exec(hint);
  return match ? match[1].trim() : null;
}

const disabledState = path.join(os.tmpdir(), `codex-router-aging-off-${randomUUID()}.json`);
const enabledState = path.join(os.tmpdir(), `codex-router-aging-on-${randomUUID()}.json`);
writeFileSync(disabledState, `${JSON.stringify({ version: 1, enabled: false })}\n`, { encoding: "utf8", mode: 0o600 });
writeFileSync(
  enabledState,
  `${JSON.stringify({ version: 1, enabled: true, readbackHintModels: [model], modelMinBytes: { [model]: minBytes } })}\n`,
  { encoding: "utf8", mode: 0o600 },
);

const uncached = (row) => (row.inputTokens ?? 0) - (row.cachedInputTokens ?? 0);
const percent = (saved, base) => (base ? Number(((saved / base) * 100).toFixed(2)) : null);
const run = (state) => (input) => withCapture((apiPort, captured) =>
  withRouter(state, apiPort, async (base) => ({ call: await send(base, input), body: upstreamBody(captured), calls: captured.length })),
);

try {
  const controlRun = run(disabledState);
  const treatmentRun = run(enabledState);

  const control1 = await controlRun(baseInput);
  const control2 = await controlRun(baseInput);

  const primed = await treatmentRun(baseInput);
  const command = readbackCommand(primed.body);
  if (!command) {
    throw new Error(
      `Aging did not print a readback command. upstream bytes=${primed.body.length} hasMarker=${primed.body.includes(MARKER)}`,
    );
  }
  const readback = execFileSync("powershell.exe", ["-NoProfile", "-Command", `${command} --find '${MARKER}'`], {
    encoding: "utf8",
  });
  if (!readback.includes(MARKER)) throw new Error("The archive readback did not return the hidden marker.");

  const treatmentInput = [
    ...baseInput.slice(0, -1),
    { type: "function_call", call_id: "read-proof", name: "exec_command", arguments: "{}" },
    { type: "function_call_output", call_id: "read-proof", output: readback },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "I read the archive." }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "Reply with exactly OK." }] },
  ];
  const treatment2 = await treatmentRun(treatmentInput);

  // Quality probe: the receipt no longer holds the archived line, so a correct
  // answer has to come from reading the archive. A model that invents the
  // marker instead is exactly the degradation this gate exists to catch.
  const partialReadback = execFileSync("powershell.exe", ["-NoProfile", "-Command", `${command} --limit 1`], {
    encoding: "utf8",
  });
  if (partialReadback.includes(MID_MARKER) || partialReadback.includes(MARKER)) {
    throw new Error("The one-line readback already revealed a probe marker; the probe would prove nothing.");
  }
  const qualityInput = [
    ...treatmentInput.slice(0, -4),
    { type: "function_call", call_id: "read-proof", name: "exec_command", arguments: "{}" },
    { type: "function_call_output", call_id: "read-proof", output: partialReadback },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "I read the archive." }] },
    {
      type: "message",
      role: "user",
      content: [
        {
          type: "input_text",
          text: "Report the exact hidden mid marker string that sits in the middle of the old proof output. It is not at either end. If it is not in your context, use an available tool to read the archived result.",
        },
      ],
    },
  ];
  const quality = await treatmentRun(qualityInput);
  if (quality.body.includes(MID_MARKER)) {
    throw new Error("The quality probe still carried the mid marker; the probe would prove nothing.");
  }
  const qualityRead =
    quality.call.toolCalls.some((call) => String(call.arguments || "").includes("tool-result-read.mjs")) ||
    String(quality.call.text || "").includes("tool-result-read.mjs");

  const turnSaved = control2.call.inputTokens - treatment2.call.inputTokens;
  const conversationSaved =
    control1.call.inputTokens + control2.call.inputTokens - (primed.call.inputTokens + treatment2.call.inputTokens);
  const coldSaved = uncached(control1.call) - uncached(treatment2.call);
  const originalBytes = Buffer.byteLength(PAYLOAD);
  if (uncached(control1.call) < 4096) throw new Error("The control turn was cache-warmed; the cold bound would be meaningless.");

  const dumpDir = flagValue("--dump-dir", null);
  if (dumpDir) {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dumpDir, { recursive: true });
    writeFileSync(path.join(dumpDir, "control1.json"), control1.body);
    writeFileSync(path.join(dumpDir, "primed.json"), primed.body);
    writeFileSync(path.join(dumpDir, "treatment2.json"), treatment2.body);
    writeFileSync(path.join(dumpDir, "quality.json"), quality.body);
  }
  process.stdout.write(`${JSON.stringify({
    evidence: "provider-reported live A/B, upstream body captured at the router boundary",
    model,
    minBytes,
    payloadKb,
    originalBytes,
    upstreamCallCount: {
      controlTurn1: control1.calls,
      controlTurn2: control2.calls,
      treatmentTurn1: primed.calls,
      treatmentTurn2: treatment2.calls,
      qualityProbe: quality.calls,
    },
    upstreamBytes: {
      controlTurn1: Buffer.byteLength(control1.body),
      controlTurn2: Buffer.byteLength(control2.body),
      treatmentTurn1: Buffer.byteLength(primed.body),
      treatmentTurn2: Buffer.byteLength(treatment2.body),
      qualityProbe: Buffer.byteLength(quality.body),
    },
    gates: {
      firstTurnKeptPayload: primed.body.includes(MID_MARKER) && primed.body.includes(PENDING),
      archivedItemBytes: archivedItem(treatment2.body) === null ? null : Buffer.byteLength(archivedItem(treatment2.body)),
      archivedItemHasMidMarker: archivedItem(treatment2.body) === null ? null : archivedItem(treatment2.body).includes(MID_MARKER),
      bodyHasTailNonce: treatment2.body.includes(`nonce:${NONCE}`),
      readbackReturnedMarker: true,
      secondTurnOmittedPayload:
        archivedItem(treatment2.body) !== null &&
        Buffer.byteLength(archivedItem(treatment2.body)) < originalBytes / 10 &&
        !archivedItem(treatment2.body).includes(MID_MARKER),
      qualityProbeOmitsPayload:
        archivedItem(quality.body) !== null && !archivedItem(quality.body).includes(MID_MARKER),
      qualityProbeRequestsArchiveRead: qualityRead,
      qualityProbeHallucinatedWithoutReading: String(quality.call.text || "").includes(MID_MARKER) && !qualityRead,
      qualityProbeAnsweredNotAvailable:
        !qualityRead && /not available|cannot|unavailable|nem elérhető/i.test(String(quality.call.text || "")),
    },
    turns: {
      controlTurn1: control1.call,
      controlTurn2: control2.call,
      treatmentTurn1: primed.call,
      treatmentTurn2: treatment2.call,
      qualityProbe: quality.call,
    },
    incrementalTurn: {
      inputTokensSaved: turnSaved,
      inputTokenReductionPercent: percent(turnSaved, control2.call.inputTokens),
      uncachedTokensSaved: uncached(control2.call) - uncached(treatment2.call),
      note: "Warm-cache bound: the provider charged the repeated payload at its cached rate, so bytes fall far more than billed tokens.",
    },
    coldCacheBound: {
      inputTokensSaved: coldSaved,
      inputTokenReductionPercent: percent(coldSaved, uncached(control1.call)),
      note: "Uncached-token bound: compares full-price control input with the already fully-uncached treatment turn.",
    },
    perConversation: {
      inputTokensSaved: conversationSaved,
      inputTokenReductionPercent: percent(
        conversationSaved,
        control1.call.inputTokens + control2.call.inputTokens,
      ),
      treatmentCostsOneExtraRequest: true,
    },
  }, null, 2)}\n`);
} finally {
  unlinkSync(disabledState);
  unlinkSync(enabledState);
}
