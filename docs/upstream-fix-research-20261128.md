# Related upstream and public fixes — 2026-11-28

This note compares the Codex Router fixes with public issues, source, and API
guidance found on GitHub, GitLab, and vendor documentation. Links are evidence
for the reported failure modes, not a claim that the other project and this
router share the same implementation.

## OpenAI Responses under `store:false`

OpenAI's Responses documentation says that a stateless or zero-retention
reasoning flow must replay the completed reasoning item, including its
`encrypted_content`, and must not depend on a server-persisted item reference.
The public error is:

`Item with id 'rs_...' not found. Items are not persisted when store is set to false.`

Related public implementations:

- OpenAI, Create a model response: https://developers.openai.com/api/reference/resources/responses/methods/create
- OpenAI, Migrate to the Responses API: https://developers.openai.com/api/docs/guides/migrate-to-responses
- `farion1231/cc-switch` rectifies opaque reasoning state for this exact error: https://github.com/farion1231/cc-switch/blob/2212741fc430b21f79838b31b2ce330de71de9c0/src-tauri/src/proxy/opaque_state_rectifier.rs
- `rowboatlabs/rowboat` makes the request self-contained by removing persisted references and replaying full items: https://github.com/rowboatlabs/rowboat/blob/b3ff6af5cdab8ef68210d43f4ee72117b518b3f2/apps/x/packages/core/src/models/codex.ts

The local fix follows the same boundary: stateless reasoning continues across
turns without re-sending an upstream-only `rs_...` reference that the serving
provider did not persist.

## Provider item IDs and tool namespaces

`fc_...`, `ctc_...`, and `tsc_...` are not interchangeable across a lowered
Responses tool history. A proxy can break the next turn if it converts a
`function_call` into a `custom_tool_call` or `tool_search_call` while retaining
the upstream `fc_` ID. Public reports include:

- `Wei-Shaw/sub2api` issue #6146: https://github.com/Wei-Shaw/sub2api/issues/6146
- `router-for-me/CLIProxyAPI` issue #6142: https://github.com/router-for-me/CLIProxyAPI/issues/6142

The sub2api report documents both `ctc` and `tsc` failures. CLIProxyAPI also
shows that dropping `tool_search` declarations on non-Responses routes makes
the first request carry the complete tool catalog, measured by that reporter at
roughly 120K tokens. This matches the local 2.65 MB tool-schema diagnosis and
supports keeping `tool_search` available or pruning schemas before forwarding.

## `stream_options` on a non-native Responses target

A portable or translated route may reject `stream_options` because only a
native Responses target can honor its full contract. The local adapter strips
or does not emit the field when translating, following the same direction seen
in public proxy implementations:

- `NousResearch/hermes-agent` records a strict-endpoint 400/422 and disables
  `stream_options` for subsequent streams on that route: https://github.com/NousResearch/hermes-agent/blob/9c601008f68e6ff00f1e958cb26d82908bc303d5/agent/agent_init.py
- `XGrowthLab/xhub` treats unknown Responses stream-option keys as requiring a native Responses boundary: https://github.com/XGrowthLab/xhub/blob/14248c3fad151496109e7b3a5ec5c8312613b3f1/internal/llm/dialogue/responses_stream_options.go
- `stanfordnlp/dspy` explicitly separates Chat streaming from the native Responses engine: https://github.com/stanfordnlp/dspy/blob/644e1a93d52805fe19b796750e63e6590e2ae905/dspy/clients/engines/litellm_engine.py

## Duplicate `tool_search`

A long-lived process can accumulate the same schema when callers mutate a
cached tool list. DeepSeek, Kimi, and MiMo reject the duplicate name with HTTP
400. `NousResearch/hermes-agent` fixed this by returning a shallow copy from its
tool-definition cache:

- https://github.com/NousResearch/hermes-agent/blob/9c601008f68e6ff00f1e958cb26d82908bc303d5/model_tools.py

The local router uses the same defensive rule: provider-facing declarations
are deduplicated and the deferred search declaration is not sent twice when it
is both persisted and re-added for the current turn.

## Windows PowerShell 5.1 collection materialization

Public Windows scripts report that materializing a generic list through
`@($Items)` or `return @($records)` can throw
`System.ArgumentException: Argument types do not match` under Windows
PowerShell 5.1. They use `.ToArray()` before exposing the result:

- `wenlan-app/wenlan`, first-run PowerShell observation: https://github.com/wenlan-app/wenlan/blob/9a0c37cc35d005416c4a7b36b295023a5e159854/scripts/first-run/windows-nsis.ps1
- `wenlan-app/wenlan`, companion process-inventory note: https://github.com/wenlan-app/wenlan/blob/9a0c37cc35d005416c4a7b36b295023a5e159854/scripts/first-run/windows-zip.ps1

The local canonical helper therefore converts the accumulator with `.ToArray()`
and tests zero-, one-, and many-record paths under Windows PowerShell 5.1.

## Service supervision

The local Windows service uses Task Scheduler with a logon trigger, a recurring
heartbeat, `IgnoreNew`, `StartWhenAvailable`, bounded restart, and a hidden
launcher. The public searches did not reveal a directly reusable Codex Router
implementation, so this part was validated against the router's own supported
service installer and live task state rather than copied from another project.