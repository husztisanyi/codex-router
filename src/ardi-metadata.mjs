import { AsyncLocalStorage } from "node:async_hooks";
import { authenticatedRoute, secretEqual } from "./caller-auth.mjs";

const requestScope = new AsyncLocalStorage();
const fields = ["program", "task", "run", "role", "agent", "runtime"];
const roles = ["builder", "reviewer"];
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/;
const rolePrefix = "CODEX_ROUTER_ARDI_";

function configurationError() {
  const error = new Error("ARDI role routing configuration is incomplete or unsafe.");
  error.code = "ardi_role_config_invalid";
  error.status = 503;
  return error;
}

function validSecret(value) {
  return typeof value === "string" && value.length >= 24 &&
    Array.from(value).every((character) => character >= "!" && character <= "~");
}

function roleEnv(role, kind) {
  return rolePrefix + kind + "_" + role.toUpperCase() + "_KEY";
}

// Both caller and gateway capabilities are required together. A request cannot
// opt into role-owned gateway credentials merely by naming a role in a header.
export function ardiRoleConfig(env = process.env) {
  const configured = roles.map((role) => ({
    role,
    caller: env[roleEnv(role, "CALLER")],
    gateway: env[roleEnv(role, "GATEWAY")],
  }));
  if (configured.every((entry) => !entry.caller && !entry.gateway)) return undefined;
  if (!configured.every((entry) => validSecret(entry.caller) && validSecret(entry.gateway))) {
    throw configurationError();
  }
  const callerValues = configured.map((entry) => entry.caller);
  const gatewayValues = configured.map((entry) => entry.gateway);
  const sharedCallers = [env.CODEX_ROUTER_CALLER_KEY, env.KIMI_ROUTER_CALLER_KEY]
    .filter((value) => typeof value === "string" && value.length);
  const sharedGateways = [env.CODEX_ROUTER_INTERNAL_KEY, env.KIMI_INTERNAL_KEY]
    .filter((value) => typeof value === "string" && value.length);
  if (new Set(callerValues).size !== callerValues.length ||
      new Set(gatewayValues).size !== gatewayValues.length ||
      gatewayValues.some((value) => callerValues.some((caller) => secretEqual(caller, value))) ||
      sharedCallers.some((shared) => callerValues.some((caller) => secretEqual(shared, caller))) ||
      sharedGateways.some((shared) => gatewayValues.some((gateway) => secretEqual(shared, gateway)))) {
    throw configurationError();
  }
  return Object.fromEntries(configured.map((entry) => [entry.role, entry]));
}

export function ardiUsageMetadata(input, { forcedRole } = {}) {
  if (!input || !fields.every((field) => typeof input[field] === "string" && identifier.test(input[field]))) {
    return undefined;
  }
  if (!roles.includes(input.role) || forcedRole !== undefined && input.role !== forcedRole) return undefined;
  const metadata = Object.fromEntries(fields.map((field) => [field, input[field]]));
  return {
    ...metadata,
    budgetScope: fields.map((field) => metadata[field]).join(":"),
    ...(forcedRole === undefined && input.roleAuthenticated !== true ? {} : { roleAuthenticated: true }),
  };
}

export function ardiCallerRole(pathname, env = process.env) {
  const config = ardiRoleConfig(env);
  if (!config) return undefined;
  for (const role of roles) {
    const route = authenticatedRoute(pathname, config[role].caller);
    if (route !== undefined) return { role, route };
  }
  return undefined;
}

// The generic caller endpoint keeps attribution-only headers. Role-scoped
// caller endpoints prove the role through a distinct path capability, and only
// those requests may select the matching LiteLLM gateway key.
export function withArdiRequest(headers, operation, options = {}) {
  const env = options.env ?? process.env;
  const candidate = readArdiRequest(headers, env, options.role);
  if (!candidate && options.role !== undefined) {
    const error = new Error("ARDI request metadata is incomplete or invalid.");
    error.code = "ardi_metadata_invalid";
    error.status = 400;
    throw error;
  }
  return requestScope.run(candidate, operation);
}

function readArdiRequest(headers, env, forcedRole) {
  if (forcedRole === undefined) {
    return ardiUsageMetadata(Object.fromEntries(fields.map((field) => [
      field, headers["x-ardi-" + field] ?? env["CODEX_ROUTER_ARDI_" + field.toUpperCase()],
    ])));
  }
  // Role-scoped traffic must identify every run explicitly. It cannot fall
  // back to process-wide defaults that would merge unrelated tasks in a meter.
  return ardiUsageMetadata(
    Object.fromEntries(fields.map((field) => [field, headers["x-ardi-" + field]])),
    { forcedRole },
  );
}

export function ardiLoopbackHeaders(headers) {
  const context = readArdiRequest(headers, process.env);
  if (!context) return {};
  return Object.fromEntries(fields.map((field) => ["x-ardi-" + field, context[field]]));
}

export function currentArdiMetadata() {
  return requestScope.getStore();
}

export function isAuthenticatedArdiRequest() {
  return currentArdiMetadata()?.roleAuthenticated === true;
}

export function ardiGatewayHeaders(target, configuredOrigin, managedScope, env = process.env) {
  const context = currentArdiMetadata();
  if (!context) return {};
  const targetOrigin = new URL(target).origin;
  if (!context.roleAuthenticated) {
    if (!configuredOrigin || targetOrigin !== configuredOrigin) return {};
    // Attribution only. Gateway keys or key-bound tags enforce role and scope.
    const headers = { "x-litellm-spend-logs-metadata": JSON.stringify({ ardi: context }) };
    if (managedScope === context.budgetScope) {
      headers["x-litellm-tags"] = fields.map((field) => "ardi_" + field + ":" + context[field]).join(",");
    }
    return headers;
  }
  if (!configuredOrigin || targetOrigin !== configuredOrigin) {
    const error = new Error("An authenticated ARDI request may only use its configured gateway.");
    error.code = "ardi_gateway_required";
    error.status = 403;
    throw error;
  }
  const config = ardiRoleConfig(env);
  if (!config?.[context.role]) throw configurationError();
  return {
    Authorization: "Bearer " + config[context.role].gateway,
    "x-litellm-spend-logs-metadata": JSON.stringify({ ardi: context }),
    "x-litellm-tags": fields.map((field) => "ardi_" + field + ":" + context[field]).join(","),
  };
}
