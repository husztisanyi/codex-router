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
keeps a 2,048-token reserve below the model's auto-compaction boundary. Terra
therefore receives 128,000 tokens: the published 900,000-token auto-compaction
threshold leaves enough room inside the 1,050,000-token context. Live probes
confirmed that Terra accepts 32,768, 65,536, and 128,000. An explicit caller
value remains unchanged, and `store: true` or another generic provider never
receives this default. User-model entries may declare their real
`maxOutputTokens`; that metadata and its route fingerprint now survive
curation, so a future lower-output API model caps the derived budget correctly.

## Regression evidence

- `node --test --test-timeout=180000 test/generic-routing.test.mjs`: 13/13 pass.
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
