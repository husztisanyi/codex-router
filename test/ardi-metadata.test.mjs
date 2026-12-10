import assert from "node:assert/strict";
import test from "node:test";
import {
  ardiCallerRole,
  ardiGatewayHeaders,
  ardiRoleConfig,
  currentArdiMetadata,
  withArdiRequest,
} from "../src/ardi-metadata.mjs";

const builderCaller = "synthetic-builder-caller-capability-value";
const reviewerCaller = "synthetic-reviewer-caller-capability";
const builderGateway = "sk-synthetic-builder-gateway-capability";
const reviewerGateway = "sk-synthetic-reviewer-gateway-capability";
const sharedCaller = "synthetic-shared-router-caller-capability";
const sharedGateway = "synthetic-shared-gateway-capability";
const env = {
  CODEX_ROUTER_CALLER_KEY: sharedCaller,
  CODEX_ROUTER_INTERNAL_KEY: sharedGateway,
  CODEX_ROUTER_ARDI_CALLER_BUILDER_KEY: builderCaller,
  CODEX_ROUTER_ARDI_CALLER_REVIEWER_KEY: reviewerCaller,
  CODEX_ROUTER_ARDI_GATEWAY_BUILDER_KEY: builderGateway,
  CODEX_ROUTER_ARDI_GATEWAY_REVIEWER_KEY: reviewerGateway,
};
const metadata = { program: "program-1", task: "task-1", run: "run-1", role: "builder",
  agent: "agent-1", runtime: "codex" };
const headers = Object.fromEntries(Object.entries(metadata).map(([field, value]) => ["x-ardi-" + field, value]));

test("ARDI role configuration is all-or-nothing and reserves shared capabilities", () => {
  assert.equal(ardiRoleConfig({}), undefined);
  const invalidConfig = (error) => error.code === "ardi_role_config_invalid";
  assert.throws(() => ardiRoleConfig({ CODEX_ROUTER_ARDI_CALLER_BUILDER_KEY: builderCaller }), invalidConfig);
  assert.throws(() => ardiRoleConfig({ ...env, CODEX_ROUTER_ARDI_CALLER_BUILDER_KEY: sharedCaller }), invalidConfig);
  assert.throws(() => ardiRoleConfig({ ...env, CODEX_ROUTER_ARDI_GATEWAY_BUILDER_KEY: sharedGateway }), invalidConfig);
  assert.throws(() => ardiRoleConfig({ ...env, CODEX_ROUTER_ARDI_GATEWAY_REVIEWER_KEY: builderGateway }), invalidConfig);
});

test("a role path capability selects only its own gateway key and tags", async () => {
  const path = "/_codex-router/" + builderCaller + "/v1/responses";
  assert.deepEqual(ardiCallerRole(path, env), { role: "builder", route: "/v1/responses" });
  assert.equal(ardiCallerRole("/_codex-router/" + sharedCaller + "/v1/responses", env), undefined);
  await withArdiRequest(headers, async () => {
    assert.equal(currentArdiMetadata().roleAuthenticated, true);
    assert.equal(currentArdiMetadata().role, "builder");
    const gateway = ardiGatewayHeaders("http://127.0.0.1:4000/v1/responses",
      "http://127.0.0.1:4000", undefined, env);
    assert.equal(gateway.Authorization, "Bearer " + builderGateway);
    assert.equal(gateway["x-litellm-tags"],
      "ardi_program:program-1,ardi_task:task-1,ardi_run:run-1,ardi_role:builder," +
      "ardi_agent:agent-1,ardi_runtime:codex");
    assert.deepEqual(JSON.parse(gateway["x-litellm-spend-logs-metadata"]).ardi,
      { ...metadata, budgetScope: "program-1:task-1:run-1:builder:agent-1:codex",
        roleAuthenticated: true });
    await assert.rejects(async () => ardiGatewayHeaders("http://127.0.0.1:4999/v1/responses",
      "http://127.0.0.1:4000", undefined, env), (error) => error.code === "ardi_gateway_required");
  }, { env, role: "builder" });
});

test("header attribution alone cannot select a role gateway key", async () => {
  await withArdiRequest(headers, async () => {
    assert.equal(currentArdiMetadata().roleAuthenticated, undefined);
    const gateway = ardiGatewayHeaders("http://127.0.0.1:4000/v1/responses",
      "http://127.0.0.1:4000", undefined, env);
    assert.equal(gateway.Authorization, undefined);
    assert.equal(gateway["x-litellm-tags"], undefined);
    assert.deepEqual(JSON.parse(gateway["x-litellm-spend-logs-metadata"]).ardi,
      { ...metadata, budgetScope: "program-1:task-1:run-1:builder:agent-1:codex" });
  }, { env });
  assert.throws(() => withArdiRequest({ ...headers, "x-ardi-role": "reviewer" },
    () => undefined, { env, role: "builder" }), (error) => error.code === "ardi_metadata_invalid");
});
