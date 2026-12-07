# Test impact analysis

`shrk tests impact --files a,b` (also `--since <ref>`, `--staged`, `--plan`, `--bundle`) answers: *given these
files changed, which specs does the import graph reach, which projects are affected, and how much of that can the
analysis vouch for?*

The answer is `sharkcraft.test-impact/v2`. It replaces v1 (file-name guesses with a percentage `confidence`); v1 is
`deprecated` in `shrk schemas inventory` and there is no compatibility layer.

## What it does

- **One authority.** `analyzeTestImpact` (`@shrkcrft/inspector`) is the only place specs are selected. The CLI, the
  MCP tool `get_test_impact`, `impact tests`, `tests missing`, `bundle`, `delegate`, delegate grounding and the
  review packets all read its result.
- **One walk.** The reverse closure of `@shrkcrft/graph` (`GraphQueryApi.reverseClosure`, with attribution) is
  handed to the engine by the caller, because `inspector` is below `graph` in the layer order. Without it the method
  is `file-name`, completeness `partial` (`method-file-name`) and the verdict NOT VERIFIED.
- **Test files are the graph's `test` tag** (`isTestPath` in the TypeScript extractor). A file the graph does not
  tag but whose name has `spec` or `test` as a dot- or dash-separated part, or that lies under an `e2e` directory,
  is listed in `unclassifiedTestCandidates` and the result is `partial` (`unclassified-test-candidates`). An input that looks like a test but is not tagged one is listed too (distance 0).
- **The walk follows** value, type-only, dynamic `import()`, `require`, side-effect imports and `export … from`
  (`analysis.edgeKinds`, `followsTypeOnly`, `followsDynamic`). Distance is the number of edges from the input to the
  spec. A file reached from several inputs keeps its minimum distance, `via` is the smallest input path at that
  distance and `viaCount` the number of distinct inputs tied there (each deleted input counts once however many paths it has; a live and a deleted input tie as two).
- **Deleted inputs.** A deleted file is walked in the previous generation (the one the refresh started from) and
  continued in the current one from the files that still exist, keeping the distance already travelled. A spec whose
  shortest path used a previous-generation edge carries `historicalEdges: true`. A deleted file that is in neither
  retained generation gives `deleted-file-history-unavailable` naming it.
- **Test-support files.** A TypeScript or JavaScript file under a `__tests__/` or `__mocks__/` directory whose name
  has no `.spec.` or `.test.` part (`__tests__/helpers.ts`, `__mocks__/x.ts`) is a test-support file. Every other
  test-tagged file (Go `*_test.go`, Python `test_*.py`, JVM `*Test*`, …) stays a spec: a runner does not execute it, so it is not a
  spec and `tests confirm` would never find it in a report. The walk still goes through it, so the specs that import
  it are selected. Such files are listed in `testSupport[]` (sorted), also when one is itself an input. This is a
  recorded deviation (plan 26.3): WP4's first rule counted them as specs.
- **Ownership.** `impactedProjects` and `testProjects` use `resolveOwningProject` (`@shrkcrft/workspace`): the nearest
  ancestor with a `project.json`, else with a `package.json` other than the root's, else the workspace root.
  `impactedProjects` holds every project that has an input or a reached file, with or without specs;
  `testProjects` only those with selected specs.

## Verdict, completeness, coverage

| Field | Meaning |
|---|---|
| `verdict` | `pass` only with `index.state` `current` or `refreshed` **and** completeness `complete`. Otherwise `not-verified` (exit 2). |
| `completeness.status` | `complete`, `partial` (something was not walked or could not be trusted) or `none` (nothing could be analyzed: no inputs, every input outside the graph, or a configuration input changed). |
| `completeness.reasons[].code` | `depth-limit`, `unresolved-input`, `input-not-in-graph`, `deleted-file-history-unavailable`, `changed-during-analysis`, `method-file-name`, `index-not-current`, `graph-inputs-changed`, `unclassified-test-candidates`, `no-inputs` (no input files were given: a contract addition to the plan's list), `input-outside-workspace` (an input resolves outside the root, by path or symlink; refused), `analysis-timed-out` (the second observation passed the read's deadline), `spec-outside-workspace` (a spec reached through a symlink whose real path is outside the root is not selected). |
| `coverage` | The `IVerdictCoverage` behind a not-verified verdict: input files expected, examined, and which were not. |

An empty selection with `complete` states an observation about static imports in the indexed generation. It never
authorizes skipping verification. `analysis.blindTo` names what static imports cannot see (runtime wiring,
configuration and generated files, files the graph does not index, non-literal dynamic imports).

### The analysis context

The analysis is tied to the generation the read verified (one load, never a second). After the walk it takes a
stat-only observation (mtime, ctime, size and inode of every file the freshness walk lists; a file whose stat differs from
the generation's fingerprint is hashed once, WP1's rule, to tell a touch from a change) and compares it with the first one:

- nothing changed: the result stands;
- a configuration input changed (the tsconfig file, `package.json`, `project.json`): NOT VERIFIED,
  `graph-inputs-changed`;
- an input, a reached file or a test file was added, changed or deleted: `partial`, `changed-during-analysis`;
- any other added or modified file: its imports are resolved with the graph's own resolver; if one reaches an input
  or a reached file the result is `partial`, otherwise it stands.

When the index was behind at the start (`--no-refresh`, the MCP server), the first observation is the freshness
walk's own, so that drift is reported once (`index-not-current`), not again as `changed-during-analysis`.

## Output

`inputs[]`, `index`, `analysis`, `completeness`, `verdict`, `coverage`, `specs[]` (with `reasons[]` of kind
`changed`, `sibling`, `imports-changed`), `impactedProjects[]`, `testProjects[]`, `unclassifiedTestCandidates[]`,
`testSupport[]`, `totals`, and, for a run that analyzed a generation, the confirmable selection: `selection`,
`attempt`, `commands[]`, `uncommanded[]`, `untrustedTestCommands[]` (and `selectionUnavailable` instead of `selection`
and `attempt` when none could be made). Every list is complete in JSON and sorted; `--limit <n>` shapes the text only.
`verdict` and `completeness` are the analysis's alone: a `pass` analysis whose selection has an unconfirmable command or
a project with no command is still a valid analysis, and `shrk tests confirm` settles it NOT VERIFIED. A NOT VERIFIED
analysis carries no selection at all (see below).

### The selection

`selection` is `{ id, createdAt, workspaceRoot, generation, specs[], dependencyDigest }` (`buildTestImpactSelection`,
`@shrkcrft/inspector`; the contract types are in `tests-selection-contract.ts`, see `docs/tests-confirm.md`).

A selection is built only for a `pass` analysis. For a NOT VERIFIED analysis there is no `selection`, `attempt` or
`commands[]`, no spec is pinned and no dependency digest is computed (`tests confirm` refuses such a selection anyway,
`selection-verdict-not-pass`), and `selectionUnavailable` names the class. Conclusively unverifiable: a completeness
code a re-run alone cannot clear (`depth-limit`, `unresolved-input`, `input-not-in-graph`,
`unclassified-test-candidates`, `no-inputs`, `input-outside-workspace`, `spec-outside-workspace`) on an index that is
current; the text lists the codes and says `tests confirm` could never settle the analysis pass. On an index that is
not current those codes can come from the stale walk, so they are never conclusive there. Verification temporarily
unavailable: an index that is not current, an analysis deadline, inputs that changed during the walk; a re-run once
the cause clears may pass. `deleted-file-history-unavailable` on a current index cannot be told apart (a deleted
file in no retained generation, or an unreadable previous generation), so its text promises no pass. A code not in
the lists counts as temporary. The whole-suite command line is still
printed.

- `specs[]`: the selected specs with their SHA-1 from the pinned generation's fingerprints. A selected spec the
  generation does not hold (a sibling spec written after the index) cannot be pinned: there is then no selection, and
  `selectionUnavailable` says so.
- `id`: `computeSelectionId` over the root, the generation, the verdict, the completeness status, the specs, the digest
  and the commands with their report paths written back as `{report}`.
- `dependencyDigest.files[]` (`path`, `sha1`, sorted, the selected specs excluded):
  - the **forward import closure** of the selected specs, from the generation's fingerprints. It is the walk that
    `GraphQueryApi.reverseClosure` runs, turned around (`GraphQueryApi.forwardClosure`; one walk function, a different
    step), over every import kind the reverse walk follows. A package or an unresolved import is no file of the
    generation and is not in it (the lockfile covers packages);
  - the **configuration and dependency-resolution inputs**, from the files on disk: the tsconfig files the resolver
    reads (`tsconfig.base.json`, `tsconfig.json` at the root), the runner configs (`vitest.config.*`, `vite.config.*`,
    `vitest.workspace.*`, `jest.config.*`, `jest.preset.*`, `bunfig.toml`) in each test project's root and in the
    workspace root, the `package.json` and `project.json` files from each spec's directory up to the root, and the
    lockfile (`bun.lock`, `bun.lockb`, `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`). A
    file that is absent is not listed.
- `workspaceRoot`: the real path of the root `inspectWorkspace({ startDir: cwd })` finds, the function `tests confirm`
  uses. When the analysis root (the graph's and `inspectSharkcraft`'s) is another directory, there is no selection
  (`selectionUnavailable`): run from the workspace root.

`attempt` is `{ id, createdAt, dir }`: a random id, the time, and `attemptDirectory`. The CLI creates `dir` when it
prints commands, and creates nothing else (no `attempt.json`: `tests confirm` reads the attempt from the selection
document). The MCP tool returns the same data and never creates it.

`commands[]` holds one command per impacted test project that has selected specs, built by `renderTestCommands` from
the LOCAL `testCommands` with the project executor (`readProjectTestExecutor`), numbered `0, 1, 2, …` in print order
(projects in name, then root, order; a project with no command consumes no index), each `report` =
`attemptReportPath(attempt.dir, index)`. The choice between a project's `specs` and `project` template does not depend
on the attempt directory (the byte bound is measured on the `{report}` template text). `uncommanded[]` lists the test
projects that got no command with their code and reason; with no `testCommands` at all every project is there, and
the text keeps the whole-suite command, labelled not targeted and not confirmable. Pack `testCommands` are refused
(local configuration only): each is in `untrustedTestCommands[]` and on stderr as `plane: pack <name>: <where>
ignored — <reason>`.

`--out <file>` writes exactly the document `--json` prints to that path (the user's own path; an existing directory is
refused, exit 3), so one run gives the readable text on stdout and the confirmable document in the file; the text's
confirm line then names that file. Without `--out`, text mode still prints the commands and creates the attempt
directory, but names no file: the confirm line says the document is needed (re-run with `--out <file>`, a new attempt,
or with `--json`). The MCP tool writes nothing.

The text output prints, for each command, its `display` and its expected specs, the attempt id, and how to confirm:
`shrk --cwd <root> tests confirm --selection <file>`, where `<file>` is the `--out` file of this run (the attempt printed in the text is the attempt in that file). It
states that a non-zero exit of a test command is a failure whatever `tests confirm` says, because SharkCraft runs
nothing and does not observe a process exit.

### Limits of the digest

- The resolver reads only the root `tsconfig.base.json` / `tsconfig.json` and does not follow `extends`; the digest
  follows the same rule, so an edit to an extended tsconfig is not detected. Project-level tsconfigs
  (`tsconfig.spec.json` and the like) are not in the digest.
- Configuration files (tsconfig, runner configs, `package.json`/`project.json`, lockfile) are hashed from disk when
  the selection is built; the specs and the closure files come from the generation's fingerprints. A config file
  that appears after the selection (a new vitest config, a new lockfile) is not in the digest.
- A digest or configuration input whose real path is outside the workspace (a symbolic link) makes the selection
  unavailable (`selectionUnavailable`: `dependency-outside-workspace: <path>`); nothing outside is hashed. The
  containment guard reads the tree as it was when a directory was first asked about in one build: a directory
  swapped for a symlink mid-build by someone who can write inside the workspace can get a stale "inside" answer.
- The `plane:` report covers the manifest-level and `contributions.*` `testCommands` keys of valid packs.
  `config.testCommands`, nested plane elements and invalid packs are never commands, but are not all reported.

### Attempt directories

Every run that prints commands creates its attempt directory under `.sharkcraft/reports/tests/<selectionId>/<attemptId>/`
(also a text run without `--out`). It stays empty unless a report is written, and nothing cleans it up. The
directory is created one component at a time and only under real directories: a symbolic link in any component, or a
component that is not a directory, or a failed mkdir, creates nothing more, prints no command and exits 2 with
`attempt-dir-not-canonical`. `--out` opens the file with `O_NOFOLLOW` (a symbolic link at the leaf is refused),
creates no parent directory, overwrites an existing regular file (an existing file keeps its mode; a new one is created
with mode 0o600, because it holds the workspace root and file hashes), refuses anything that is not a regular file (a
FIFO included, without blocking) and exits 2 when the write fails.

### Volatile fields

Equal trees and an equal generation give byte-identical output once these are removed: `index.lastIndexedAt`,
`index.reason` and `index.state` (a refresh in this run reports `refreshed`, the next run `current`),
`selection.createdAt`, `attempt.*` (id, time and directory) and every `commands[].report` and the part of
`commands[].argv` and `commands[].display` that is the report path. `selection.id` is stable for equal trees,
generation and configuration: it does not hash the attempt. `shrk tests impact` run twice on an unchanged tree prints
the same bytes apart from these.

## Helpers

- `shrk tests suggest <file>`: the idiomatic test path for a file.
- `shrk tests missing --files a,b`: the expected spec path for each input that is not a spec and has none named
  after it. Exits 2 when the analysis is not verified.
- `shrk impact tests …`: the same analysis under `impact`.

## Exit codes and index states

`0` verdict `pass`; `2` NOT VERIFIED. A missing or corrupt index, a refresh that timed out and a lock timeout each
produce a v2 document with `index.state` `missing`, `corrupt`, `refresh-timed-out` or `lock-timeout` (never a stack
trace on stdout); the refresh notice goes to stderr. `--no-refresh` (or `SHRK_GRAPH_NO_REFRESH`) never writes; an
index behind the tree is `stale` and NOT VERIFIED.

## MCP

`get_test_impact` returns the same v2 document with `verdict`, `coverage` and the selection (`selection`, `attempt` as a computed path, `commands[]`). It answers from the cached generation,
measures it against the working tree, and never refreshes or writes (no file, no directory, no spawn). A tree behind
the index is NOT VERIFIED, with `nextCommand`, and carries no selection. The attempt directory is never created there.

## Limits

The number of input files is **not capped**. Measured on the NGE worktree: 20,000 inputs take 1.6 s; 100,000 nonexistent inputs take 5.1 s and a response of about 24 MB. Unresolved-import lookups are by specifier stem, so the cost is linear in the inputs. A caller that wants a bound passes fewer files; the read's deadline still ends the second observation (`analysis-timed-out`).

Symbolic links to directories are followed after the real tree has been walked, and each directory is walked once by its real path: a file that has a real path in the tree is listed once, under that path; a link adds only directories the real tree does not reach (listed under the link path).
