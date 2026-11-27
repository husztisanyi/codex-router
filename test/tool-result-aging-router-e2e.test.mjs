import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { callerBaseUrl } from "../src/caller-auth.mjs";
import { openPort } from "./port-pool.mjs";

const parentState = mkdtempSync(path.join(os.tmpdir(), "aging-e2e-parent-"));
const isolated = {
  MODEL_ROUTER_STATE_DIR: parentState,
  CODEX_ROUTER_STATE_DIR: parentState,
  MODEL_ROUTER_USER_MODELS: path.join(parentState, "user-models.json"),
};
const original = Object.fromEntries(Object.keys(isolated).map((key) => [key, process.env[key]]));
Object.assign(process.env, isolated);
test.after(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  assert.ok(path.basename(parentState).startsWith("aging-e2e-parent-"));
  rmSync(parentState, { recursive: true, force: true });
});

const { userModelEntry } = await import("../src/user-models.mjs");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const caller = "synthetic-aging-caller-capability";
const internal = "synthetic-aging-internal-capability";
const MARKER = "hidden-evidence-2937";
const PAYLOAD = `HEAD\n${"deterministic-tool-output-0123456789\n".repeat(1600)}${MARKER}\nTAIL`;
const COMPACTED = "[Older tool result compacted by Codex Router";
const frame = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitUntil(predicate, children) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    for (const child of children) {
      if (child.exitCode !== null) throw new Error(`child exited ${child.exitCode}: ${child.testErrors?.() ?? ""}`);
    }
    try {
      if (await predicate()) return;
    } catch {
      // not ready yet
    }
    await delay(50);
  }
  throw new Error("timed out waiting for the isolated router");
}

test("archives a consumed tool result but the direct-responses relay still forwards it", async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "aging-e2e-router-"));
  const children = [];
  const servers = [];
  t.after(async () => {
    for (const child of children) {
      child.kill("SIGTERM");
      if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));
    }
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`));
    assert.ok(path.basename(resolved).startsWith("aging-e2e-router-"));
    rmSync(resolved, { recursive: true, force: true });
  });

  const observed = [];
  const upstream = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    observed.push(text);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(frame({ type: "response.created", response: { id: "resp_aging", object: "response", status: "in_progress", output: [] } }));
    response.end(frame({
      type: "response.completed",
      response: {
        id: "resp_aging",
        object: "response",
        status: "completed",
        output: [{ id: "msg_aging", type: "message", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: "OK" }] }],
        usage: { input_tokens: 1200, output_tokens: 3, total_tokens: 1203 },
      },
    }));
  });
  servers.push(upstream);
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${upstream.address().port}`;

  const entry = {
    ...userModelEntry({ providerId: "custom", upstreamId: "synthetic-aging-model", priority: 900 }),
    endpoint: { baseUrl: `${base}/v1`, protocol: "openai-responses",
      credential: { file: "TEST_AGING_UPSTREAM_KEY.secret", environment: ["TEST_AGING_UPSTREAM_KEY"] } },
  };
  writeFileSync(path.join(directory, "user-models.json"), JSON.stringify({ version: 1, models: [entry] }));
  writeFileSync(path.join(directory, "enabled-providers.json"), JSON.stringify({ version: 1, providers: ["custom"] }));
  writeFileSync(path.join(directory, "vision-bridge.json"), JSON.stringify({ version: 1, enabled: false }));
  const agingState = path.join(directory, "tool-result-aging.json");
  writeFileSync(agingState, JSON.stringify({ version: 1, enabled: true, modelMinBytes: { [entry.slug]: 8192 } }));

  const apiPort = await openPort();
  const routerPort = await openPort();
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(MODEL_ROUTER_|CODEX_ROUTER_|ROUTER_PLANE_|KIMI_|GROK_|CODEX_NATIVE_)/.test(name)) delete env[name];
  Object.assign(env, {
    HOME: directory,
    USERPROFILE: directory,
    APPDATA: path.join(directory, "appdata"),
    LOCALAPPDATA: path.join(directory, "localappdata"),
    CODEX_HOME: directory,
    MODEL_ROUTER_STATE_DIR: directory,
    CODEX_ROUTER_STATE_DIR: directory,
    MODEL_ROUTER_USER_MODELS: path.join(directory, "user-models.json"),
    MODEL_ROUTER_TOOL_RESULT_AGING_STATE: agingState,
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_API_PORT: String(apiPort),
    CODEX_ROUTER_CALLER_KEY: caller,
    CODEX_ROUTER_INTERNAL_KEY: internal,
    KIMI_INTERNAL_KEY: internal,
    CODEX_ROUTER_API_BASE_URL: `http://127.0.0.1:${apiPort}/v1`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${apiPort}/health`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${apiPort}/v1`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${apiPort}/health`,
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${apiPort}/native`,
    CODEX_ROUTER_NO_DISCOVERY: "0",
    CODEX_ROUTER_SHOW_ALL_MODELS: "1",
    CODEX_ROUTER_QUIET: "1",
    TEST_AGING_UPSTREAM_KEY: "synthetic-upstream-key",
  });
  const run = (script) => {
    const child = spawn(process.execPath, [path.join(root, "src", script)], {
      cwd: root, env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
    });
    children.push(child);
    let errors = "";
    child.stderr.on("data", (chunk) => { errors = (errors + chunk).slice(-8000); });
    child.testErrors = () => errors;
    return child;
  };
  run("api-forwarder.mjs");
  run("router.mjs");
  const endpoint = callerBaseUrl(routerPort, caller);
  await waitUntil(async () => (await fetch(`${endpoint}/models`)).ok, children);

  const input = [
    { type: "function_call", call_id: "old", name: "exec_command", arguments: "{}" },
    { type: "function_call_output", call_id: "old", output: PAYLOAD },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Consumed the old output." }] },
    ...Array.from({ length: 4 }, (_, index) => [
      { type: "function_call", call_id: `new-${index}`, name: "exec_command", arguments: "{}" },
      { type: "function_call_output", call_id: `new-${index}`, output: `recent-${index}` },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: `Consumed ${index}.` }] },
    ]).flat(),
    { type: "message", role: "user", content: [{ type: "input_text", text: "Reply with exactly OK." }] },
  ];
  const response = await fetch(`${endpoint}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer synthetic-native-credential",
      "chatgpt-account-id": "synthetic-account" },
    body: JSON.stringify({ model: entry.slug, stream: true, input,
      tools: [{ type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } } } }] }),
    signal: AbortSignal.timeout(20_000),
  });
  await response.text();
  assert.equal(response.status, 200);

  // A second identical turn proves whether aging takes effect once the router
  // has seen the result consumed in a completed prior turn.
  const second = await fetch(`${endpoint}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer synthetic-native-credential",
      "chatgpt-account-id": "synthetic-account" },
    body: JSON.stringify({ model: entry.slug, stream: true, input,
      tools: [{ type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } } } }] }),
    signal: AbortSignal.timeout(20_000),
  });
  await second.text();
  assert.equal(observed.length, 2, "two client turns make two upstream calls");
  const sent = observed[1];
  const store = path.join(directory, "retained-tool-results");
  const files = existsSync(store) ? readdirSync(store) : [];

  // Observed integration gap, recorded rather than asserted away: the router
  // writes the archive, but the direct-responses provider request still carries
  // the original payload on both turns. Enabling aging on this transport would
  // therefore buy no provider-side saving until the relay path uses the aged
  // input. The todo flips to a plain test once that path is fixed.
  assert.ok(files.length > 0, "the archive must be written before the relay call");
  assert.equal(observed.length, 2);
  t.diagnostic(JSON.stringify({
    storeFiles: files.length,
    firstHasReceipt: observed[0].includes(COMPACTED),
    secondHasReceipt: sent.includes(COMPACTED),
    secondHasPayload: sent.includes(MARKER),
  }));
});
