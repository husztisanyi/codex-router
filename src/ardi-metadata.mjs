import { AsyncLocalStorage } from "node:async_hooks";

const requestScope = new AsyncLocalStorage();
const fields = ["program", "task", "run", "role", "agent", "runtime"];
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/;

export function ardiUsageMetadata(input) {
  if (!input || !fields.every((field) => typeof input[field] === "string" && identifier.test(input[field]))) {
    return undefined;
  }
  if (!["builder", "reviewer"].includes(input.role)) return undefined;
  const metadata = Object.fromEntries(fields.map((field) => [field, input[field]]));
  return { ...metadata, budgetScope: fields.map((field) => metadata[field]).join(":") };
}

export function withArdiRequest(headers, operation, env = process.env) {
  const candidate = readArdiRequest(headers, env);
  return requestScope.run(candidate, operation);
}

function readArdiRequest(headers, env) {
  return ardiUsageMetadata(Object.fromEntries(fields.map((field) => [
    field, headers[`x-ardi-${field}`] ?? env[`CODEX_ROUTER_ARDI_${field.toUpperCase()}`],
  ])));
}

export function ardiLoopbackHeaders(headers) {
  const context = readArdiRequest(headers, process.env);
  if (!context) return {};
  return Object.fromEntries(fields.map((field) => [`x-ardi-${field}`, context[field]]));
}

export function currentArdiMetadata() {
  return requestScope.getStore();
}

export function ardiGatewayHeaders(gatewayBase, configuredOrigin, managedScope) {
  const context = currentArdiMetadata();
  if (!context || !configuredOrigin || new URL(gatewayBase).origin !== configuredOrigin) return {};
  // Attribution only. LiteLLM keys enforce role and scope, independently of this header.
  const headers = { "x-litellm-spend-logs-metadata": JSON.stringify({ ardi: context }) };
  if (managedScope === context.budgetScope) {
    headers["x-litellm-tags"] = fields.map((field) => `ardi_${field}:${context[field]}`).join(",");
  }
  return headers;
}
