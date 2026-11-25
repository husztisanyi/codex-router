# Windows OpenCode Go pilot patch

This patch targets router revision `7e7350e7b579b8b5b2085ee4bafc216c13e2c6d9` and assumes an existing, authorized local router and OpenCode Go account. It contains the model registry entries, Desktop request compatibility, and a reproducible picker catalog generator. It is a patch for the router, not a Desktop plugin installer.

Apply with `git am` on a branch at the named revision. Generate a candidate from the current account model catalog and verify it before replacing the catalog configured in Codex:

```powershell
node scripts/build-windows-go-pilot-catalog.mjs NATIVE_JSON CANDIDATE_JSON
```

For an existing pilot with a custom seed template, pass it as the middle argument. Back up the active catalog and Codex configuration, keep the existing provider and credentials, and use the existing launcher to restart the router. Reopen Desktop to reload the catalog. To set the general effort default, use `model_reasoning_effort = "medium"` in the root Codex configuration.

The three manual Go models advertise Desktop-compatible controls. Extra High is forwarded as Max for these routes. DeepSeek defaults to Medium, which DeepSeek maps to its High tier, and also offers Low and Extra High. Auto retains its existing route-specific effort policy.

Desktop may persist named `codex_app` and `agent` tool results without their originating call ID. The router preserves those Codex-owned results as readable conversation history before a strict Responses provider sees them; malformed results from other namespaces still fail closed.

Rollback by restoring the backed-up files and reverting the patch on the local router branch, then restart the router and reopen Desktop. Do not package account catalogs, keys, local settings, chat data or diagnostic logs.
