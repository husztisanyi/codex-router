# Andor router runtime acceptance — 2026-11-28

This record captures the live state after the final OpenAI API credential and
Windows service repair. It contains no API key, caller capability, or private
token.

## Runtime identity

- Host: Andor PC.
- Router source: `C:\Users\felha\Documents\Codex\codex-router`.
- Router state: `C:\Users\felha\.codex\codex-router-pilot`.
- Published source: branch `codex/openai-api-hybrid`, tag `andor-ready-20261128`, commit `2601c225c106f3666a8c8458e02c34572107422b`.
- Desktop config: `openai_base_url = http://127.0.0.1:4222/v1`; the selected port is also present in the launcher and state.
- Router listener: `4222`; API forwarder listener: `4203`.
- `/health` during acceptance: `ok:true`, `degraded:[]`, compatibility layer disabled without an invalid definition.
- Catalog: `merged-models.json`, 19 models; root reasoning default `medium`.

The 4222/4203 pair is an intentional local-port choice on this host. The
launcher, generated configuration, service record, and health check must all
use the same pair.

## Protected OpenAI API credential

The `openai-api` provider uses `https://api.openai.com/v1` with the
`openai-responses` adapter and a protected credential reference in
`provider-credentials.json`. The key was supplied through the router's
`providers generic credential openai-api set --stdin` path; it never appeared in
argv, Git, documentation, or the verification output.

The earlier 401 was not a bad key. The key file had been written directly, but
the provider had no active credential record or `credentialRef`, so the router
did not resolve it. Writing through the credential command repaired that
ownership boundary atomically.

## Live model acceptance

| Model | Effort | Result | Evidence |
| --- | --- | --- | --- |
| DeepSeek V4.1 Flash | medium | PASS | `ANDOR-DS-OK`, exit 0 |
| GLM-5.3 | xhigh | PASS | `ANDOR-GLM-OK`, exit 0 |
| GLM-5.3 Flash | low | PASS | `ANDOR-GLMF-OK`, exit 0 |
| MiniMax M3.1 Flash | low | PASS | `ANDOR-MM-OK`, exit 0 |
| Terra (api) | medium | PASS | HTTP 200, `ANDOR-TERRA-MEDIUM-OK-20261128` |
| Sol (api) | medium | PASS | HTTP 200, `ANDOR-SOL-MEDIUM-OK-20261128` |

DeepSeek also completed a two-round shell tool exercise: it ran `echo STEP-ONE`
and then `echo STEP-TWO` in separate tool calls and returned exactly
`STEP-ONE STEP-TWO`.

The picker/catalog exposes the supported effort ladders. The root, DeepSeek,
Terra, and Sol defaults are `medium`; GLM-5.3 uses `xhigh`, GLM-5.3 Flash and
MiniMax use `low`. Terra and Sol expose `low`, `medium`, `high`, `xhigh`, `max`,
and `ultra`, with the 500000 context and 425000 compaction settings.

## Service and recovery

The previous `Codex Router` scheduled task was disabled and its last run had
failed. After the router was observed idle, the task XML was exported to:

`C:\Users\felha\.codex\codex-router-pilot\backups\task-repair-20261128-151837\Codex Router.xml`

The repository's supported service installer then repaired the task:

- task state: `Running`;
- task enabled: `true`;
- service status: `installed:true`, `loaded:true`, `state:running`;
- action: hidden `wscript.exe` launcher;
- triggers: at user logon and a recurring heartbeat;
- settings: `IgnoreNew`, `StartWhenAvailable`, and bounded automatic restart;
- post-install health: `ok:true`, `degraded:[]`.

This proves the managed service handoff and healthy start. A destructive
crash-injection test was not performed because other live chats immediately
resumed through the router.

## Reasoning-alias regression closure

After the protected OpenAI API credential was refreshed through Infisical, the
plain Terra no-effort probe returned HTTP 200. The effort-bearing probe still
returned a local HTTP 400 because Codex sent both `reasoning.effort` and the
legacy `reasoning_effort`; the strict Responses normalizer correctly rejected
that ambiguous pair before any upstream request.

Commit `20cf1e420f18e33ada7e4ba521c54cbe7856c533` resolves the boundary
condition by collapsing the two aliases only when their values agree. A
conflicting pair remains a fail-closed error. The change is covered by the
adapter regression suite and received an independent APPROVE review.

Live acceptance after the fix:

| Model | Basic | Streaming | Tool calling | Stateless tool result | Compaction |
| --- | --- | --- | --- | --- | --- |
| Terra (api), medium | PASS | PASS | PASS | PASS | PASS |
| Sol (api), medium | PASS | PASS | PASS | PASS | PASS |

The latest usage rows for both models are `HTTP 200`, outcome `completed`, with
positive input and output token counts. These checks ran while new user traffic
was already active, so they also exercised normal concurrent operation.

The managed `Codex Router` task is enabled and running with an interactive logon
trigger plus a one-minute heartbeat/repetition trigger. Its hidden launcher uses
`IgnoreNew`, `StartWhenAvailable`, and automatic restart settings. A restart
through the service control path returned to `ok:true`, `degraded:[]`; the
observed task result `0x800710E0` is the expected ignored duplicate heartbeat
while the task is already running, not evidence that logon startup is absent.
## Remaining platform boundary

The Andor local llama route and Mac Studio bridge were not listening during
acceptance, and no `andor/*` or `macstudio/*` entries were present in the
catalog. They remain blocked rather than being reported as working. The four
OpenCode Go routes and both separately funded OpenAI API routes are operational.

## Rollback

The task definition backup is the path above. Router state and configuration
were snapshotted during installation under the same `backups` tree. A rollback
must restore the service definition together with the matching launcher,
configuration, and provider state; changing only one layer can reintroduce a
port or credential mismatch.