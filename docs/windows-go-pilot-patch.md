# Windows OpenCode Go pilot patch

This patch targets router revision `7e7350e7b579b8b5b2085ee4bafc216c13e2c6d9` and assumes an existing, authorized local router and OpenCode Go account. It contains the model registry entries, Desktop request compatibility, and a reproducible picker catalog generator. It is a patch for the router, not a Desktop plugin installer.

Apply with `git am` on a branch at the named revision. Before publication, back up the coupled runtime and picker state as one set: `user-models.json`, `merged-models.json`, the native source catalog used as authority, and the model-picker or local-refresher state. Keep the existing provider and credentials.

Set each OpenAI API runtime model to the native route's safe context and 85% compaction values. For the current Terra and Sol routes those values are 500,000 and 425,000. Generate a candidate from the current account model catalog:

```powershell
node scripts/build-windows-go-pilot-catalog.mjs NATIVE_JSON CANDIDATE_JSON
```

For an existing pilot with a custom seed template, pass it as the middle argument. The builder fails closed when a native route is missing, when native Responses Lite or standalone-search capability is withdrawn, or when the runtime `user-models.json` sizing or standalone-search capability does not match the hardened published entry. Resolve that error by correcting the inputs and rebuilding. Validate the candidate, replace the active catalog through the existing publication path, restart the router with the existing launcher, and read back `/health`. Reopen Desktop to reload the catalog. To set the general effort default, use `model_reasoning_effort = "medium"` in the root Codex configuration.

The three manual Go models advertise Desktop-compatible controls. Extra High is forwarded as Max for these routes. DeepSeek defaults to Medium, which DeepSeek maps to its High tier, and also offers Low and Extra High. Auto retains its existing route-specific effort policy.

Desktop may persist named `codex_app` and `agent` tool results without their originating call ID. The router preserves those Codex-owned results as readable conversation history before a strict Responses provider sees them; malformed results from other namespaces still fail closed.

Rollback restores the backed-up `user-models.json` and `merged-models.json` together with the matching native and picker state, then reverts the patch on the local router branch. A user-model-only rollback can leave Desktop using compact 500k/425k metadata while the API forwarder derives an output budget from stale 1.05m/900k metadata. After restoring the coherent set, restart the router, read back `/health`, and verify one OpenAI API usage record before reopening Desktop. Do not package account catalogs, keys, local settings, chat data or diagnostic logs.

The OpenAI API variants use the native Terra and Sol route as their sizing and tool-surface authority. The builder caps their effective context to the native 500,000-token window, reserves 15% for compaction, and enables Responses Lite plus standalone search. This keeps the app and MCP registry behind the compact client search surface instead of placing several megabytes of eager tool schemas in every provider request. A failing Windows request carried 50 eager definitions totaling 2,682,020 bytes, while the short user text was only a small fraction of that payload. The router's 836,947-token figure was a fallback estimate because the provider returned no usable input count. After the correction, live usage records show zero top-level schema bytes, positive measured input counts of roughly 34,000-42,000 tokens, and multi-turn Terra and Sol completions. Compaction is retained for conversation history, but it is not treated as a repair for fixed tool-schema cost. Existing user-model context values cannot widen the published API window.
