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
`totals`. Every list is complete in JSON and sorted; `--limit <n>` shapes the text only.

Commands (`commands[]`, `selection`, `uncommanded[]`) are not part of this schema yet. The text output names the
repository's whole-suite test command (built by the one workspace command builder), labelled as the whole-suite
command and never as a targeted one, or says "nothing to run" and why.

### Volatile fields

Equal trees and an equal generation give byte-identical output once these are removed: `index.lastIndexedAt`,
`index.reason` and `index.state` (a refresh in this run reports `refreshed`, the next run `current`). (Later releases add `selection.id`, `createdAt` and report paths.) `shrk tests impact` run twice on
an unchanged tree prints the same bytes.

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

`get_test_impact` returns the same v2 document with `verdict` and `coverage`. It answers from the cached generation,
measures it against the working tree, and never refreshes or writes (no file, no directory, no spawn). A tree behind
the index is NOT VERIFIED, with `nextCommand`.

## Limits

The number of input files is **not capped**. Measured on the NGE worktree: 20,000 inputs take 1.6 s; 100,000 nonexistent inputs take 5.1 s and a response of about 24 MB. Unresolved-import lookups are by specifier stem, so the cost is linear in the inputs. A caller that wants a bound passes fewer files; the read's deadline still ends the second observation (`analysis-timed-out`).

Symbolic links to directories are followed after the real tree has been walked, and each directory is walked once by its real path: a file that has a real path in the tree is listed once, under that path; a link adds only directories the real tree does not reach (listed under the link path).
