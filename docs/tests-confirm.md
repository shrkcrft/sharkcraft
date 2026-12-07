# `shrk tests confirm`

`shrk tests confirm` answers one question from files: did the specs a `tests impact` selection chose actually run,
and did they pass? It reads the selection document and the report files of one attempt. It runs no test and no
command, and the engine creates nothing. (The CLI's one write is the dispatcher's usage log,
`.sharkcraft/usage/commands.jsonl`, which every verb gets; it is off with `SHARKCRAFT_USAGE_DISABLED=1` or in the config.)
It executes no project code: the checkout root is found by looking for marker files, never by loading the project's
configuration or knowledge files.

```bash
shrk tests confirm --selection tests-impact.json [--attempt <id>] [--report <file>]... [--json]
```

- `--selection` (required): the `tests impact` JSON file.
- `--attempt <id>`: asserts which attempt is being confirmed; it must be the attempt the selection document carries,
  otherwise the selection result is NOT VERIFIED (`attempt-mismatch`).
- `--report <file>` (repeatable): the report files to read. Each must be one of the attempt's assigned report paths
  (relative and absolute spellings are compared as real paths). Without `--report`, every assigned report path is read.
  When `--report` is given, a command whose assigned report is not named has no evidence (`report-missing`).

Exit codes follow the gate convention: `0` pass, `1` fail, `2` NOT VERIFIED, `3` a malformed invocation.

## The process exit status is not observed

`tests confirm` reports `observesProcessExit: false`. **A non-zero exit of a test command is a failure whatever
`tests confirm` says.** The residual case is a rerun of an attempt's command that fails or is interrupted without
writing a report: the earlier report stays at the assigned path and `tests confirm` alone passes. A rerun is a new
attempt, and a workflow that runs the printed commands must check each command's exit status itself.

## What the contract contains

`tests impact` produces, and `tests confirm` reads (types exported from `@shrkcrft/inspector`, schema
`docs/schemas/test-selection.schema.json`):

| Part | Fields |
|---|---|
| `verdict` | the analysis verdict; `tests impact` builds a selection only for `pass`, and `confirm` still settles any other verdict NOT VERIFIED (a hand-edited or older document) |
| `selection` | `id`, `createdAt`, `workspaceRoot` (real path), `generation`, `specs[]` (`path`, `sha1`), `dependencyDigest.files[]` (`path`, `sha1`) |
| `attempt` | `id`, `createdAt`, `dir` = `<workspaceRoot>/.sharkcraft/reports/tests/<selectionId>/<attemptId>/` |
| `commands[]` | `index`, `project`, `cwd`, `argv`, `display`, `displayShell`, `scope`, `expectedSpecs[]`, `template`, `templateId`, `report`, `binary`, `confirmable`, `unconfirmableReason?` (`confirm` judges by `index`, `project`, `cwd`, `argv`, `expectedSpecs`, `template`, `report`, `confirmable`; the others are for the person running the command) |

- **Selection id.** `selection.id` is the SHA-256 of the canonical JSON (keys sorted) of: the workspace root, the
  generation id, the analysis `verdict` and `completeness.status`, the specs sorted by path with their SHA-1, the
  dependency digest sorted by path, and, per command in index order, its `project`, `cwd`, `argv` with the report
  path written back as `{report}`, sorted `expectedSpecs`, `template` and `confirmable`. Excluded: the report paths,
  the attempt and the timestamps (they derive from the id or vary per call), so the identity is not circular.
  `computeSelectionId` and `selectionIdPayload` are the one implementation; `tests confirm` recomputes the id and
  refuses a document that does not match it (`selection-id-mismatch`).
- **Attempt.** Each `tests impact` call makes an attempt with a random id (`[A-Za-z0-9_-]`, distinct from the
  selection id). `attemptDirectory` and `attemptReportPath` compute paths and create nothing: the CLI creates the
  directory when it prints commands (and nothing else: no `attempt.json`, because `tests confirm` reads the attempt
  from the selection document and nothing else reads such a file), the MCP server returns the attempt data and never
  creates it. Each command writes its own report path; concurrent attempts never share a path. An
  attempt's commands are run once.
- **Dependency digest.** The stored SHA-1 of every file in the forward import closure of the selected specs, and
  of the configuration and dependency-resolution inputs of the run: the tsconfig file, the runner config (vitest or
  jest), the package.json files on the path to the specs and the lockfile. `tests impact` produces them (the exact
  list is in `docs/test-impact.md`, "The selection"); `tests
  confirm` treats every digest file as a source (`sources-changed`), so a changed lockfile or runner config is NOT
  VERIFIED.

- **What a document from `tests impact` satisfies.** Every command's `argv` holds its report path verbatim and
  absolute; `attempt.id` is `[A-Za-z0-9_-]`; `selection.id` is 64 hex digits; `selection.workspaceRoot` is the real
  path of the root `inspectWorkspace({ startDir: cwd })` finds, which is the root `tests confirm` finds when it runs
  from the same directory (or any directory with the same root); `completeness.status` is present. Run `tests
  impact` and `tests confirm` from the same directory: from a nested package with its own `package.json` the root is
  that package, and a confirm run elsewhere refuses with `workspace-mismatch`.

- **Getting the document.** `shrk tests impact ... --out <file>` writes the document (the same bytes as `--json`) while
  printing the text; `--json > <file>` does the same. Run the commands of that run, then `tests confirm --selection <file>`.

## Four results, settled in this order

The verdict is `pass` only when all four pass; otherwise the first result that is not `pass` decides. Execution
and outcome are `not-verified` when the evidence is not valid. All four are computed whenever the selection
document parses, so a partial selection that was fully executed shows `execution: pass`, `outcome: pass` and
the verdict `not-verified` through its selection result.

| # | Result | NOT VERIFIED when | FAIL when |
|---|---|---|---|
| 1 | selection | the document does not parse (`selection-unparseable`, `selection-unreadable`); its own verdict is not `pass` (`selection-verdict-not-pass`); no spec (`empty-selection`); specs but no command (`no-commands`); a command is `confirmable: false` (`command-unconfirmable`, with its reason); `--attempt` is not the document's attempt (`attempt-mismatch`); the id does not match the content (`selection-id-mismatch`); the attempt paths are not the computed ones (`attempt-paths-inconsistent`); a selected spec that no command expects (`spec-not-assigned`); two commands with one `index` (`duplicate-command-index`); a confirmable command with no expected spec (`command-no-expected-specs`); the checkout this command runs in is not the selection's workspace root (`workspace-mismatch`); a command expects a spec the selection does not list (`expected-spec-not-selected`) | never |
| 2 | evidence | a report is not an assigned path (`report-not-assigned`); an assigned report does not exist (`report-missing`); it does not parse (`report-unparseable`); its format is not Vitest or Jest JSON (`report-format-unsupported`); its counters disagree with its listed tests (`report-counters-inconsistent`); a Vitest report with a test still `pending` (`report-incomplete`); its `startTime` is not a finite number, is later than the clock, or is later than the report file's own modification time, each by more than 2 minutes (`report-start-invalid`); its `startTime` is before the attempt's `createdAt` (`report-before-attempt`); the assigned report is a symbolic link or not a regular file (`report-not-regular-file`), or is unreadable or over 128 MiB (`report-unreadable`); a file it names is outside the workspace root (`report-file-outside-workspace`); an expected spec's SHA-1 differs from the selection's, or the spec was modified after the report started (`spec-changed`); a dependency-digest file differs from its SHA-1 or was modified after the earliest report started (`sources-changed`) | never |
| 3 | execution | evidence not valid | an expected spec is absent from its own command's report (`missing`), or has no `passed` or `failed` test there (`not-executed`) |
| 4 | outcome | evidence not valid | an executed test failed, an extra spec included (`test-failed`); a file's status is `failed` with no failing test (`suite-error`); two reports, or two entries, disagree about one spec: one saw a failure, one a pass (`conflicting-results`) |

- **Per command.** Completeness is judged per command: each command's expected specs must appear in that command's
  own report. A spec of command 2 that only command 1's report contains is `missing` for command 2.
- **Extra specs.** A spec in a report beyond its command's expected ones is listed in `extraSpecs[]` with its status.
  Its absence is not judged; its failure counts in the outcome.
- **Duplicates.** Identical duplicate entries for one spec count once.
- **Project-wide commands** are judged by their expected specs, so a suite whose discovery missed one fails on `missing`.
- **File checks.** A report file name is resolved against the workspace root and compared as a real path.
  Content is compared by SHA-1 (`sha1OfFile` of `@shrkcrft/graph`). This is the hash branch of the fingerprint rule of
  plan 21.2 applied always: the stat-trust shortcut is never taken, because the selection stores no stat data. In
  addition, a spec or dependency file whose modification or change time is later than the earlier of the report's
  `startTime` and the report file's own modification time is refused even when its bytes are equal, because it cannot be shown that it was unchanged during the run. A
  file written and rewritten within the filesystem's timestamp resolution of the run's start is judged only by its
  content hash; the touch rule cannot see inside that window.
- **The report's `startTime` is data from the report.** It must be finite, not later than the clock plus 2 minutes
  and not later than the report file's modification time plus 2 minutes; otherwise the post-run checks above could
  be disabled by a report that claims a start in the far future.
- **Identifiers and paths.** `attempt.id` is letters, digits, `_` and `-`; `selection.id` is 64 hex digits;
  `workspaceRoot` is absolute. The attempt directory must be the canonical one on disk: its real path must equal
  `<real workspaceRoot>/.sharkcraft/reports/tests/<selectionId>/<attemptId>` (`attempt-dir-not-canonical`), so a symbolic
  link in any component (`.sharkcraft`, the selection or the attempt directory) is refused. Each assigned report must be a
  regular file, not a symbolic link, at `<index>.json` in that directory, and the attempt directory and every
  command's report path are recomputed and compared with the document. So a symbolic link at the report, or in
  `.sharkcraft`, the selection directory or the attempt directory, is refused.
- **No report is read while the selection is not well-formed.** A defect of the selection's own integrity (id or
  path mismatch, unassigned spec, duplicate index, another checkout, an undeterminable root) leaves every report
  unread (`evidence-not-read`). The analysis verdict and an unconfirmable runner are not integrity defects, so reports
  are still judged then (V15.14).
- **Reasons carry no file content** beyond names the selection itself gives: parse failures are fixed texts (`not JSON`,
  an unrecognized status), and no value or message from a report is echoed. A reason may name a workspace-relative
  spec path, a command's project name and its `unconfirmableReason` (all three come from the selection document, which
  is outside the trust boundary like the rest of it); the text output writes control characters in them as `?`.
- **Reading.** `--selection` (at most 16 MiB) and the reports (at most 128 MiB) are opened with `O_NOFOLLOW` and
  `O_NONBLOCK`, and the type and size are checked on the opened descriptor before the read: a symbolic link at the
  leaf, a FIFO, a device, a directory or an oversized file is unreadable, never read.
- **Text output** writes every character of the shared unsafe-text class (`@shrkcrft/shared`: C0, C1, the line
  and paragraph separators, every bidi control, zero-width and other invisible characters) in report-derived text
  as a `\uXXXX` escape; `--json` is raw.

## Output: `sharkcraft.tests-confirm/v1`

```text
{ schema, selectionId, attemptId, verdict,
  selection:  { result, analysisVerdict, specs, commands },
  evidence:   { result, reports[] },
  execution:  { result, missing[], notExecuted[] },
  outcome:    { result, failed[], conflicting[] },
  extraSpecs[], observesProcessExit: false, processExitRule, trustBoundary, reasons[] }
```

`reasons[]` is sorted by stage, code, command, path, detail. Every array is sorted, so equal inputs give
byte-identical output.

**Volatile fields** (removed when comparing two runs): `attemptId`, the report `path`s (they contain the selection
and attempt ids), each report's `startTime`, and, in the selection document, `selection.id` (it changes with the
generation id), `selection.createdAt` and `attempt.createdAt`.

## Report formats

- **Vitest JSON** (`vitest run --reporter=json --outputFile=<report>`, Vitest 4.x) and **Jest JSON**
  (`jest --json --outputFile=<report>`): the Jest result outline (`numTotalTests`, `numPassedTests`,
  `numFailedTests`, `numPendingTests`, `numTodoTests`, `startTime`, `testResults[]` with `name`, `status`,
  `assertionResults[].status`). One parser per format; the detector tells them apart by markers (`wasInterrupted` /
  `numRuntimeErrorTestSuites` for Jest, a `snapshot` object for Vitest) and refuses anything else.
- A test status is `passed`, `failed`, `skipped`, `pending`, `todo`, `disabled` (Jest; not executed) or `focused` (Jest; it follows its failure messages: failed when it has any, else passed). A Vitest `pending` test makes the report incomplete. Counters are checked: the total against the
  listed tests, passed, failed, skipped plus pending (plus todo when the report has no `numTodoTests`), and todo.

## Trust boundary

The checks show that a report is consistent with its attempt: the right checkout, generation and time, and
unchanged sources. They protect against accidental reuse and wrong attribution, not against a deliberately
fabricated report. No cryptographic attestation is made.

## Limits

- Vitest and Jest JSON only; any other format is NOT VERIFIED.
- The process exit status is not observed (see above).
- Coupling that static imports cannot see (registration, injection, event names, manifests, templates, styles) is
  not covered by the dependency digest; the selection states that in its own `analysis.blindTo`.
- A selection's consistency holds for the source state observed when it was made; the checks here compare the
  working tree with the selection's stored hashes and with the report's start time.
- The verb finds its checkout root with `inspectWorkspace({ startDir: cwd })` of `@shrkcrft/workspace` (its `projectRoot`, found with `detectProjectRoot`): the nearest directory,
  from the working directory upwards, holding `package.json`, `bun.lockb`, `pnpm-workspace.yaml`, `nx.json`,
  `tsconfig.base.json` or `.git` (the workspace or package root, not the directory of the SharkCraft config). It is
  the root `inspectWorkspace` and `inspectSharkcraft` report as `projectRoot`. `selection.workspaceRoot` must be the
  real path of that same function's result; a selection made in another checkout is refused (`workspace-mismatch`),
  and a root that cannot be determined is NOT VERIFIED (`workspace-root-undetermined`).
- `attempt.createdAt` and `command.unconfirmableReason` are outside the selection id; a forged value of either is
  outside the trust boundary.
- A Jest `focused` test without failure messages counts as passed; the counter check keeps that fail-safe.
- POSIX filesystems; modification and change times are read from `stat`.
