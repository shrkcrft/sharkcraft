# Changed-only preflight (R38)

`shrk preflight` orchestrates the right read-only gates for the
current change-set instead of running everything unconditionally.
It's the pre-commit / `--since <ref>` adapter and the CLI orchestrator
for the dev-cycle gate plan (read-only via the `get_dev_cycle_plan` MCP
tool — see [dev-cycle.md](./dev-cycle.md)).

## Quick start

```bash
# print the gate plan without running anything
shrk preflight --explain

# run the plan against changes since main
shrk preflight --since main

# changed-only on a specific file list
shrk preflight --files packages/inspector/src/foo.ts,packages/cli/src/main.ts
```

## Flags

```
--since <ref>                git ref baseline (e.g. main, origin/main)
--staged                     use the staged set instead
--files a,b,c                explicit file list
--profile quick|standard|strict  default: standard
--explain                    print the gate plan and exit (0, or 2 when a gate is not runnable)
--json                       emit the planner output as JSON
```

## Profile differences

| Gate | quick | standard | strict |
| --- | :-: | :-: | :-: |
| boundaries | run when engine src changed | run | run |
| imports | run when engine src changed | run | run |
| knowledge-stale | run when knowledge / src changed | run | run |
| templates-drift | run when templates / packs changed | run | run |
| self-config-doctor | run when sharkcraft/ or pack contrib changed | run | run |
| packs-signature | run when pack contributions changed | run | run |
| commands-doctor | run when CLI / catalog changed | run | run |
| safety-audit-deep | recommend (unless safety areas changed) | recommend (unless safety areas changed) | **run** always |
| tests | recommend | recommend | **run** when engine src changed |
| typecheck | recommend | **run** | **run** |

## Verdict

`shrk preflight` exits 1 when a `Run` gate with `canFail: false` fails.
It exits **2 (NOT VERIFIED)** when a gate the profile wants (a `Run` or
`Recommend` gate) has no command in this repository: the `tests` and `typecheck`
gates are the repository's own `test` / `typecheck` script, and a repository
without one cannot run them. A tests gate that is only *recommended* and has no
script therefore also exits 2. Such a gate is listed in the summary as
`NOT RUNNABLE` with its reason and has gate action `not-runnable`; it never
counts as a pass. "No gates need to run for this change-set" is printed only
when no gate applies at all. Otherwise it exits 0. The summary line shows how
many gates were run / skipped / recommended / not runnable.

JSON schema: `sharkcraft.changed-preflight/v2` (v1 is deprecated). It adds the
gate action `not-runnable` and `verdict.action: "not-verified"`; the rest is
unchanged.

The planner is exported as
`@shrkcrft/inspector / planChangedPreflight` and is pure data — the
CLI does the spawning.
