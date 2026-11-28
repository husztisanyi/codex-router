# OpenAI API stateless reasoning replay

## Scope

This repair covers the generic `openai-api` provider when a Responses request
sets `store: false`. It does not change native ChatGPT-backend handling or other
generic Responses providers.

## Root cause

Codex can replay a previous reasoning item by its `rs_...` identifier as part of
a full conversation. The ChatGPT backend tolerates that stored-reference shape,
but the public OpenAI Responses API does not persist an item created with
`store: false`. Replaying the bare identifier therefore returned:

```text
Item with id 'rs_...' not found.
Items are not persisted when `store` is set to false.
```

The API forwarder forwarded the item verbatim and returned the upstream 404 to
the Desktop user.

## Repair

For generic `openai-api` requests with `store: false`, the last-hop request
normalizer now:

- drops `reasoning` items whose `rs_...` ID has no non-empty
  `encrypted_content`;
- drops bare `item_reference` items that point at an `rs_...` ID;
- preserves encrypted reasoning, which is the replayable continuation token;
- adds `reasoning.encrypted_content` to the request's `include` list so future
  turns can use the stateless replay contract; and
- records the number of dropped references in the API-forwarder log.

The transformation is provider-scoped and runs after model resolution, before
the upstream transport. It is implemented in `src/api-forwarder.mjs`.

## Output-budget follow-up

A separate large-history failure returned `incomplete_details.reason:
max_output_tokens` for Terra Medium. A local capture endpoint proved that Codex
omitted `max_output_tokens` for this catalog route (the capture summary showed
`null`, which means absent). The public API therefore used a lower model
default, which medium-effort reasoning could exhaust before emitting visible
output or a tool call.

For `openai-api` stateless Responses requests only, the last-hop normalizer now
treats an omitted or JSON `null` value as missing and derives a safe budget. It
uses at most 128,000 tokens, respects a discovered model output ceiling, and
keeps a 2,048-token reserve below the model's auto-compaction boundary. Before
the Desktop tool-surface correction, the pilot advertised a 1,050,000-token
context and Terra therefore received 128,000 tokens. The current Windows
catalog uses the native 500,000-token context and a 425,000-token compaction
threshold, so the same rule derives a 72,952-token budget. That value comes
from the declared context and compaction boundary, not from
`estimatedInputTokens`. An explicit caller value remains unchanged, and
`store: true` or another generic provider never receives this default.
User-model entries may declare their real `maxOutputTokens`; that metadata and
its route fingerprint now survive curation, so a future lower-output API model
caps the derived budget correctly.

## Tool-surface and context-window correction

The preceding `max_output_tokens` error was not caused by a conversation that
actually contained 500,000 or 836,947 input tokens. On the failing Windows
request, OpenAI reported no usable input count, so the router substituted its
byte-based upper-bound estimate. The same usage record showed 50 eager tool
definitions occupying 2,682,020 bytes. The Mac diagnosis independently found
49 definitions occupying 2,652,398 bytes and showed that the short user text was
only a small part of the request.

The Windows catalog builder now takes the native Terra and Sol sizing and tool
capabilities as its authority. It caps the routed context to 500,000 tokens,
compacts at 425,000, enables Responses Lite, and keeps standalone search on the
deferred `tool_search` path. Native capability withdrawal clears stale routed
flags, and the build fails closed when an expected native route is absent. The
builder also requires the runtime `user-models.json` sizing to match the
hardened catalog entry, so the Desktop context and the forwarder output-budget
calculation cannot migrate independently. This removes the eager MCP schemas
from every turn while preserving the available tools. Compaction alone would
not fix the problem because it does not shrink fixed per-request tool schemas.

The post-fix Windows usage records show `providerToolCount: 0`,
`providerToolSchemaBytes: 0`, positive measured input counts in the
34,000-42,000 range, and no substituted `estimatedInputTokens`. Sol completed
five consecutive turns and Terra completed seven consecutive turns through the
live router.

## Tool-search call history portability

Codex records a client-executed tool search as a `tool_search_call` whose
`call_id` pairs it with `tool_search_output`, but older portable history can
carry an `fc_...` ID on the call item. The public OpenAI Responses API validates
the item-specific prefix and rejects the whole turn with:

```text
Invalid 'input[N].id': 'fc_...'. Expected an ID that begins with 'tsc'.
```

For the `openai-api` provider only, the last-hop normalizer now maps that exact
item's `fc_` prefix to `tsc_`. It preserves the call ID, the paired
`tool_search_output`, all reasoning content, and every non-tool-search item.
The repair is independent of `store`, because the invalid item prefix is a
portable-history contract rather than a persistence issue. Other generic
Responses providers keep the caller's original ID.

## Custom-tool call history portability

On 2026-11-28 an existing Codex thread's `apply_patch` history contained a
`custom_tool_call` with an `fc_` item ID; the public API rejected it, requiring
the `ctc` prefix. The `openai-api` forwarder now canonicalizes only `fc_`
IDs on `custom_tool_call` items to `ctc_`, preserving the `call_id`, the
paired output and all other fields. Ordinary function calls, already canonical
or absent IDs, and other providers are left unchanged. The rule applies
whether or not the request stores the response.
If the replacement ID is already present in the input, the forwarder omits
the optional item ID instead of creating a duplicate; it retains `call_id`.
Both a canonical `ctc_` ID and an omitted ID were accepted by real OpenAI
API requests with paired custom-tool output on 2026-11-28. Those requests
tested the upstream contract through the previously running forwarder, not
the deployment of this new normalization.

## Regression evidence

- `node --test --test-timeout=180000 test/generic-routing.test.mjs`: 13/13 pass.
- The integrated regression reproduces the public API's `tsc_` prefix validation against `tool_search_call` and proves the `openai-api` repair does not leak to another generic Responses provider.

- `npm run check`: v2-agent applications valid, changelog fragments valid,
  syntax checks passed.
- A compressed Codex request capture decoded 2,646,979 bytes and confirmed the
  catalog route sends no explicit `max_output_tokens`.
- Live Terra Medium requests accepted output limits of 32,768, 65,536, and
  128,000.
- After restart, a Terra Medium request that omitted the output limit completed
  with HTTP 200 and `OK`.
- Isolated real OpenAI API request on the `openai-api` provider: HTTP 200,
  status `completed`, output `OK`, and the drop log present.
- Live request through `http://127.0.0.1:4202` using
  `openai-api/gpt-6.1-terra`: HTTP 200, status `completed`, output `OK`, and the
  drop log present.
- Independent restart launcher: successful, with healthy listeners on ports
  4202 and 4211.
- Post-restart health: `ok: true`, `degraded: []`.

## Proven boundary

`IMPLEMENTATION_PASS`, `INTEGRATION_PASS`, `LIVE_E2E_PASS`, and
`RESTART_RECOVERY_PASS` are demonstrated for this repair. The primary
implementation commit is `e6fc6707f66eececaae88d4a9c96806d4804843f`; the
output-budget follow-up is `1bcd9e803e687bb24aba982a71f01e6b60dfcbcf`.
