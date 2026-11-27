# Windows PowerShell 5.1 router recovery

This note records the local router-service failure observed on 2026-11-26 and
the evidence boundary for its repair. It does not change provider credentials,
model funding, or startup-task ownership.

## Task contract

- **Objective:** make the router process helper safe under Windows PowerShell
  5.1 and retain independent router startup and recovery.
- **Allowed scope:** the canonical process helper, its regression test,
  the existing `.codex` compatibility shim, the existing PowerShell lifecycle
  scripts, and this documentation.
- **Forbidden scope:** credential rotation, provider or billing changes,
  installation of another service or scheduler, and replacement of the
  authoritative Task Scheduler lifecycle.
- **Acceptance criteria:** empty, one-record, and many-record process lists must
  work under Windows PowerShell 5.1; related scripts must parse; the running
  router must remain healthy; and recovery must be invoked outside the model
  connection.
- **Rollback:** restore the versioned source/test from Git and the timestamped
  local backup before deployment, then use the existing independent controller
  to restart the router.

## Root cause

Windows PowerShell 5.1 rejected the following conversion when `$Items` was a
`System.Collections.Generic.List[object]`:

```powershell
return [object[]]@($Items)
```

The cast and array subexpression attempted to materialize the generic list as
one conversion input and raised `System.ArgumentException` (`Az argumentumtípusok
nem egyeznek.`). This prevented the verified-process lookup from returning even
when the router was not running.

The canonical helper now converts the finite list with a direct array cast:

```powershell
return [array]$Items
```

Callers retain enumeration and wrap the result with `@()` where collection
shape matters. The regression test covers zero, one, and three records and also
guards the source against reintroducing either the old `return @($records)` form
or the unsafe `[object[]]@($Items)` pair.

Owner verification parses the Windows command line and requires the expected
script path as the first executable argument after Node. A script whose name
merely starts with `router.mjs`, or a helper that only mentions the expected
path later in its argument list, does not count as the router owner. Startup
cleanup also recognizes persisted state in either `pids.json` or the legacy
`pids.txt`.

## Source and launcher ownership

- The checked-in source is
  `scripts/windows-pilot-process.ps1`.
- `C:\Users\user\.codex\codex-router-pilot\codex-router-process.ps1` is now a
  thin compatibility shim. It dot-sources the checked-in helper through the
  existing `router-src` junction, so lifecycle scripts and tests use one
  authoritative implementation.
- No launcher-generator mechanism exists in this checkout. The existing
  `start-codex-router.ps1`, `restart-codex-router.ps1`, `stop-codex-router.ps1`,
  `watch-codex-router.ps1`, and `register-startup-task.ps1` scripts remain under
  the existing `.codex\codex-router-pilot` state directory.

## Independent lifecycle

The existing scheduled-task chain is:

```text
Task Scheduler
  -> CodexRouterWatchdog (every minute)
  -> run-powershell-hidden.vbs
  -> Windows PowerShell 5.1
  -> watch-codex-router.ps1
  -> restart-codex-router.ps1
  -> start-codex-router.ps1
```

`CodexRouterStartup` starts the service at user logon. The watchdog and restart
controller use named mutexes, verify process identity and script ownership, cap
restart attempts and time, probe health after launch, and write their results to
`watchdog.log`, `restart.log`, and `startup.log`.

## Regression evidence

- Before the repair, Windows PowerShell 5.1 raised
  `System.ArgumentException` at `return [object[]]@($Items)`.
- The final targeted PowerShell and fail-safe test run passed 15/15. It covers
  zero, one, and three process records, exact Node-script ownership, both
  `pids.json` and `pids.txt`, unknown published slugs, and duplicate published
  slugs.
- Windows PowerShell 5.1.26100 parsed the canonical helper, the shim, and all
  related lifecycle scripts: 11/11, with no parser errors.
- A read-only live invocation under Windows PowerShell 5.1 returned both the
  4202 and 4211 owners as verified records.
- The watchdog's 2026-11-26 run recovered the service after repeated failures:
  it recorded `recovery restart completed successfully` at 23:46:32, after the
  replacement pair reported healthy listeners at 23:46:29. The scheduled task
  returned result `0`.
- The live `/health` endpoint returned `ok:true`, `degraded:[]`, and listeners
  on 4202 and 4211 after the repair.
- The wider targeted router acceptance runs passed 166/166 core/failover tests
  and 397/397 tool, streaming, provider transport, and restart tests.

The current source fix is regression-tested. A second forced live restart is
only safe after all active generations are idle; it is not required to diagnose
or repair the PowerShell conversion failure. Because other chats were generating
during final acceptance, a forced restart of this exact final source remains
`UNPROVEN_FAILURE_MODES` even though the same independent controller previously
recovered the service and the live process helper now verifies the running pair.

## Local rollback material

Timestamped copies made before the canonical list conversion are stored under:

```text
C:\Users\user\.codex\codex-router-pilot\ps51-normalizer-fix-20261126-235509\
```

Copies made before the independent-review fixes are stored under:

```text
C:\Users\user\.codex\codex-router-pilot\review-fix-20261127-031029\
```

The retained test logs and portability backups are under:

```text
C:\Users\user\.codex\codex-router-pilot\evidence\ps51-20261127-013542\
```

The earlier manual repair remains backed up at:

```text
C:\Users\user\.codex\codex-router-pilot\codex-router-process.ps1.bak-20261126-234541
```