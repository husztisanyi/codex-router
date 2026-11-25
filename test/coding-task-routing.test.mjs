import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  AUTO_MODEL, FLASH_MODEL, SOL_MODEL, TERRA_MODEL, classifyCodingTask,
  codingPilotCatalog, resolveCodingAuto,
} from "../src/coding-task-routing.mjs";

test("cheap assignments are narrow and ambiguous work chooses Terra", () => {
  assert.equal(classifyCodingTask("Kisebb hibajavítás egy fájlban."), "flash");
  assert.equal(classifyCodingTask("Small bug fix in the production migration."), "terra");
  assert.equal(classifyCodingTask("Please fix it"), "terra");
  assert.equal(classifyCodingTask("single-file " + "a".repeat(1700)), "terra");
});

test("binding survives process restart and rejects joining a different history", (t) => {
  const stateDir = mkdtempSync(path.join(tmpdir(), "coding-routing-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const threadId = randomUUID();
  const request = { stateDir, threadId, payload: { input: "Fix this single-file bug" } };
  assert.deepEqual(resolveCodingAuto(request), { model: FLASH_MODEL, effort: "low", reason: "bounded-change" });
  const followUp = { ...request, payload: { previous_response_id: "resp_1", input: "Change architecture" } };
  const moduleUrl = new URL("../src/coding-task-routing.mjs", import.meta.url).href;
  const script = `import { resolveCodingAuto } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(resolveCodingAuto(${JSON.stringify(followUp)})))`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).model, FLASH_MODEL);
  assert.match(resolveCodingAuto({ ...followUp, threadId: randomUUID() }).error, /first message/);
  assert.match(resolveCodingAuto({ ...request, threadId: "../folder" }).error, /stable/);
  assert.equal(resolveCodingAuto({ ...request, threadId: randomUUID(), payload: { input: "Fix production deploy" } }).model, TERRA_MODEL);
});

test("picker lists exactly three routes plus Auto and validates its targets", () => {
  const base = {
    visibility: "list", supported_reasoning_levels: [{ effort: "medium", description: "Default" }],
  };
  const input = [TERRA_MODEL, SOL_MODEL, FLASH_MODEL, "gpt-5.5"].map((slug) => ({ ...base, slug }));
  const output = codingPilotCatalog(input);
  assert.deepEqual(output.filter((x) => x.visibility === "list").map((x) => x.slug), [
    TERRA_MODEL, SOL_MODEL, FLASH_MODEL, AUTO_MODEL,
  ]);
  assert.equal(output.find((model) => model.slug === TERRA_MODEL).default_reasoning_level, "medium");
  assert.throws(() => codingPilotCatalog(input.slice(0, 2)), /needs visible/);
});

test("desktop metadata is excluded and manual histories cannot acquire an Auto binding", (t) => {
  const stateDir = mkdtempSync(path.join(tmpdir(), "coding-routing-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const runtimePrefix = [
    { type: "additional_tools", role: "developer" },
    { type: "message", role: "user", content: [
      { type: "input_text", text: "Production migration instructions for this workspace" },
      { type: "input_text", text: "<environment_context>\ncwd\n</environment_context>" },
    ] },
  ];
  const task = { type: "message", role: "user", content: [
    { type: "input_text", text: "Targeted test" },
  ] };
  const config = { type: "configuration_update" };
  const input = [...runtimePrefix, task, config];
  const threadId = randomUUID();
  assert.equal(resolveCodingAuto({ stateDir, threadId, payload: { input } }).model, FLASH_MODEL);
  const history = [...input, { type: "message", role: "assistant", content: "Earlier turn" }];
  assert.match(resolveCodingAuto({
    stateDir, threadId: randomUUID(), payload: { input: history },
  }).error, /first message/);
});

test("Go billing records only authoritative balance and allowance values", async () => {
  const { goBillingFromResponsesEvent } = await import("../src/usage-events.mjs");
  const event = (usage) => ({type: "response.completed", response: {usage}});
  assert.deepEqual(goBillingFromResponsesEvent(event({
    cost: 0, opencode: {billing_source: "go", allowance: 0.001},
  })), {source: "go", balanceUsd: 0, allowanceUsd: 0.001});
  assert.equal(goBillingFromResponsesEvent(event({
    cost: 1, opencode: {billing_source: "byok", estimated: true},
  })), undefined);
  assert.deepEqual(goBillingFromResponsesEvent(event({
    cost: "0", opencode: {billing_source: "go", allowance: -1},
  })), {source: "go"});
});
