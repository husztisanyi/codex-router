import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
const PENDING = "[Router archive readback pending]";
const frame = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const tools = [{ type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } } } }];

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

test("a verified readback unlocks omission of the archived result", async (t) => {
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
  const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;

  const entry = {
    ...userModelEntry({ providerId: "custom", upstreamId: "synthetic-aging-model", priority: 900 }),
    endpoint: { baseUrl: `${upstreamBase}/v1`, protocol: "openai-responses",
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

  const baseInput = [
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
  const post = async (input) => {
    const response = await fetch(`${endpoint}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer synthetic-native-credential",
        "chatgpt-account-id": "synthetic-account" },
      body: JSON.stringify({ model: entry.slug, stream: true, input, tools }),
      signal: AbortSignal.timeout(20_000),
    });
    await response.text();
    assert.equal(response.status, 200);
    return observed[observed.length - 1];
  };

  const first = await post(baseInput);
  assert.ok(first.includes(MARKER), "the first turn keeps the full text while no readback is proven");
  assert.ok(first.includes(PENDING), "the first turn asks for one local readback");

  // Run exactly the readback command the router printed, then return its output
  // as a tool result in the next turn. That is what a model must do, and the
  // verified receipt is what unlocks omission.
  const parsed = JSON.parse(first);
  const carried = parsed.input.find((item) => typeof item?.output === "string" && item.output.includes(MARKER));
  assert.ok(carried, "the first request must still carry the original result");
  const footer = /Read using the local PowerShell: (& [^\n]+)/u.exec(carried.output);
  assert.ok(footer, "the pending footer must carry a readable command");
  const command = `${footer[1].trim()} --find '${MARKER}'`;
  const readbackOutput = execFileSync("powershell.exe", ["-NoProfile", "-Command", command], { encoding: "utf8" });
  assert.ok(readbackOutput.includes(MARKER), "the archive must return the original text");

  const secondInput = [
    ...baseInput.slice(0, -1),
    { type: "function_call", call_id: "read-1", name: "exec_command", arguments: "{}" },
    { type: "function_call_output", call_id: "read-1", output: readbackOutput },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Read the archive." }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "Reply with exactly OK." }] },
  ];
  const second = await post(secondInput);
  assert.ok(second.includes(COMPACTED), "a verified readback must let the router omit the original");
  const secondBody = JSON.parse(second);
  const agedItem = secondBody.input.find((item) => item?.call_id === "old" && item.type === "function_call_output");
  assert.ok(agedItem.output.startsWith(COMPACTED), "the consumed result must be replaced by a receipt");
  assert.ok(agedItem.output.length < 10000, "the receipt must be far smaller than the 59 KB original");
  assert.ok(agedItem.output.includes("sha256:"), "the receipt must name the archived digest");

  const store = path.join(directory, "retained-tool-results");
  assert.ok(existsSync(store) && readdirSync(store).length >= 1, "the archive must remain readable");
  assert.ok(existsSync(store) && readdirSync(store).length >= 1, "the archive must remain readable");

  // A second oversized result, pushed out of the protected frontier by four
  // newer ones, must be omitted without a fresh read if the proof is per
  // scope rather than per result. That single fact decides the economics.
  const SECOND_MARKER = "second-evidence-4815";
  const secondPayload = `HEAD2\n${"second-tool-output-9876543210\n".repeat(1600)}${SECOND_MARKER}\nTAIL2`;
  const thirdInput = [
    ...secondInput.slice(0, -1),
    { type: "function_call", call_id: "old2", name: "exec_command", arguments: "{}" },
    { type: "function_call_output", call_id: "old2", output: secondPayload },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Consumed the second output." }] },
    ...Array.from({ length: 4 }, (_, index) => [
      { type: "function_call", call_id: `late-${index}`, name: "exec_command", arguments: "{}" },
      { type: "function_call_output", call_id: `late-${index}`, output: `late-${index}` },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: `Consumed late ${index}.` }] },
    ]).flat(),
    { type: "message", role: "user", content: [{ type: "input_text", text: "Reply with exactly OK." }] },
  ];
  const third = await post(thirdInput);
  const thirdBody = JSON.parse(third);
  const secondAged = thirdBody.input.find((item) => item?.call_id === "old2" && item.type === "function_call_output");
  assert.ok(secondAged, "the second oversized result must still be present");
  assert.ok(secondAged.output.startsWith(COMPACTED), "a proven scope must omit later results without another read");
  assert.ok(!secondAged.output.includes(PENDING), "no readback should be requested a second time");
  t.diagnostic(JSON.stringify({
    firstKeptPayload: first.includes(MARKER),
    firstAskedForReadback: first.includes(PENDING),
    receiptBytes: Buffer.byteLength(agedItem.output),
    originalBytes: Buffer.byteLength(PAYLOAD),
    secondReceiptBytes: Buffer.byteLength(secondAged.output),
    secondNeededRead: secondAged.output.includes(PENDING),
    storeFiles: readdirSync(store).length,
  }));
});
