# ARDI-managed model routing

The router can bind a runtime request to one ARDI role and one LiteLLM virtual
key without changing ordinary provider routing. This mode is optional. It is
enabled only when all four role capabilities are present.

| Environment variable | Purpose |
| --- | --- |
| CODEX_ROUTER_ARDI_GATEWAY_ORIGIN | Exact origin of the approved LiteLLM gateway |
| CODEX_ROUTER_ARDI_CALLER_BUILDER_KEY | Builder-only caller path capability |
| CODEX_ROUTER_ARDI_CALLER_REVIEWER_KEY | Reviewer-only caller path capability |
| CODEX_ROUTER_ARDI_GATEWAY_BUILDER_KEY | LiteLLM key reserved for builder traffic |
| CODEX_ROUTER_ARDI_GATEWAY_REVIEWER_KEY | LiteLLM key reserved for reviewer traffic |

Keep the values in the router's protected service environment. The caller and
gateway capabilities must be distinct from each other and from the existing
router caller and internal capabilities. A partial or conflicting role
configuration fails closed.

## Role-scoped endpoint

Each role receives its own base URL. The secret in the path proves the role.

    http://127.0.0.1:4213/_codex-router/ROLE_CALLER_KEY/v1

The endpoint accepts the managed Responses and compact Responses POST routes.
Health, model inventory, native image/search and other router surfaces are
refused on this path.

Every request supplies these headers:

    x-ardi-program: PROGRAM
    x-ardi-task: TASK
    x-ardi-run: RUN
    x-ardi-role: BUILD_OR_REVIEW
    x-ardi-agent: AGENT
    x-ardi-runtime: RUNTIME

The role header must match the role proved by the path. The role is not
accepted from an ordinary caller or an unauthenticated metadata header.

## Gateway boundary

ARDI-managed generation must resolve to an enabled model whose target is the
configured LiteLLM origin. A native route, direct Responses provider, alternate
gateway, or failover outside that origin is refused before provider dispatch.
The matching role key is installed only at the final gateway request. It is not
forwarded to the router's API forwarding process or a direct provider.

The gateway also receives x-litellm-spend-logs-metadata with program, task,
run, role, agent, runtime and the colon-separated budget scope. It receives one
ardi_FIELD:VALUE tag for each identifier in x-litellm-tags.

The same identifiers are written to the router's atomic usage event. The
LiteLLM virtual key, its budget and any key-bound tag policy remain the
enforcement boundary. The router does not maintain a second spend ledger.

## Verification

Run the focused tests before installing a role configuration:

    node --test test/ardi-metadata.test.mjs test/direct-responses-runtime.test.mjs
    node --test test/responses-websocket.test.mjs
    npm run check

For a live check, use a zero-cost or synthetic LiteLLM model first. Confirm that
builder and reviewer requests present different authorization keys at the
gateway, that the usage event contains all six identifiers and the budget scope,
and that a direct or native model returns the ardi_gateway_required refusal
without an upstream request.
