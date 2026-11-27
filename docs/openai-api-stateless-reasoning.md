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

## Regression evidence

- `node --test --test-timeout=180000 test/generic-routing.test.mjs`: 13/13 pass.
- `npm run check`: v2-agent applications valid, changelog fragments valid,
  syntax checks passed.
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
`RESTART_RECOVERY_PASS` are demonstrated for this repair. The implementation
commit is `e6fc6707f66eececaae88d4a9c96806d4804843f`.
