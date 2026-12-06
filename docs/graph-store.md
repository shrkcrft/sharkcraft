# The code-graph store and its refresh (alpha.33)

This page is the current description of `.sharkcraft/graph/` and of how the
index is kept in step with the working tree. It supersedes the store sections
of [`code-intelligence.md`](code-intelligence.md) (the R62 design: an in-place
rewrite of one directory).

## Layout

```
.sharkcraft/graph/
  pointers/<n>            { "seq": n, "generation": "<id>" } — the highest n is current
  generations/<id>/       one published generation, never modified:
    meta.json             manifest (schema sharkcraft.graph/v2, digest, generation id)
    files.json            { path: fingerprint }
    nodes/<kind>.jsonl    one row per node, sorted by id
    edges/<kind>.jsonl    one row per edge, sorted by id
  building/<id>/          a generation being written (owner.json: pid and start time)
  writer.lock             advisory: avoids duplicate work, never needed for correctness
```

- **A read** takes the current pointer once and loads only from that
  generation, so a successful load is exactly one generation. A generation
  pruned while it is read is a failed read, retried once with the new pointer;
  a second failure is reported as NOT VERIFIED, never as a mixed answer.
- **A write** builds a whole generation under `building/`, moves it to
  `generations/`, then creates `pointers/<base+1>` with an exclusive hard link.
  Exactly one writer publishes each sequence; a writer that loses discards its
  work (an incremental refresh) or publishes on the new pointer (a full build).
  A filesystem without hard links cannot publish: the write fails and reads
  stay NOT VERIFIED.
- **Pruning** keeps the three latest publications. It removes a `building/`
  directory, or an unsealed generation, only when its writer is proven dead
  (its pid is gone, or runs with another start time), never because of age.
  While any other writer is registered, no pointer is removed, so a delayed
  writer can never reuse a sequence.
- **History** (the generation before the current one) is pointer `n-1` — a
  real publication, never an abandoned build.
- **Durability:** consistency is guaranteed across a killed process, not
  across an operating-system crash or power loss (no `fsync`). An unreadable
  generation is reported corrupt; `shrk graph index` rebuilds.
- A store written before alpha.33 (a top-level `meta.json`) is never read:
  there is no index until `shrk graph index` runs, and the first publication
  removes the old files. `shrk doctor` reports the old layout.

## Freshness

`detectGraphFreshness` measures one generation (the current one, or the one it
is given) against the working tree. It reads only that generation's
`meta.json`, `files.json` and package nodes — never the graph itself.

- A file is trusted unchanged only when its modification time and change time
  (nanoseconds), its size and its inode all match the stored fingerprint;
  otherwise its SHA-1 decides. Every write moves the change time, and no
  unprivileged process can set it back, so a same-size edit with a restored
  modification time, or a file replaced by another, is seen. Limits: a
  filesystem without a change time, and a clock reset by a privileged process.
- A file whose stat changed but whose content did not is `touched`: not
  behind; its fingerprint is renewed by the next real publication.
- **Configuration** is compared by what the resolver reads, not by file bytes:
  the tsconfig path aliases (`baseUrl` and every alias, from
  `tsconfig.base.json` and `tsconfig.json`; `extends` is not followed) and
  each workspace package's name, directory and resolved entry. A change is
  `configChanged` / `packagesChanged`, and only a full `shrk graph index`
  re-resolves every import.
- Resolution can only see files on disk: a resolution target inside a
  directory the walk skips (`node_modules`, `dist`, …) that appears or
  disappears is not a freshness input, except a workspace package entry.

## Refresh

One entry point, `refreshGraphIndex`, serves every writer: a read verb's
refresh, `shrk graph index --changed` (also `--since`, `--watch`) and
`shrk graph index`.

- **Nothing changed:** nothing is written — no lock, no pointer, no generation.
- **Incremental:** cost follows the change, not the store size. Besides the
  changed files, exactly the files whose stored edges can now be wrong are
  re-processed: imports an added or deleted file can re-resolve (a new `foo.ts`
  shadowing `foo/index.ts`, a deletion handing an import back, a `.js`
  specifier gaining its TypeScript source), every import recorded unresolved or
  as an asset, and the importers of a file whose export surface changed (its
  symbols, default-export name or re-exports), transitively through the
  barrels that re-export it. The result equals a full build of the same tree,
  row for row.
- **Full:** `shrk graph index`; also `--changed` after a configuration change
  or past the crossover drift size.
- **Read verbs** (`search`, `context`, `impact`, `hubs`, `importers`,
  `callers`, `path`) refresh first, within a 10 s budget from process start
  (`SHRK_GRAPH_READ_BUDGET_MS` overrides it). A refresh that cannot finish —
  too many changed files for a read, a configuration change, the deadline, a
  writer holding the lock — publishes nothing, and the answer is **NOT
  VERIFIED**: exit 2, `"verified": false` and an `index` object in the JSON
  (`state`, `behind`, `reason`, `nextCommand`), a notice on stderr. The
  deadline is cooperative: checked between files, directories and store files;
  the measured overshoot is in the release notes.
- `--no-refresh` / `SHRK_GRAPH_NO_REFRESH` write nothing; the freshness check
  still runs, and an index behind the tree answers NOT VERIFIED.

## Graph content rules that both builders share

- One target id per import (`file:`, `asset:`, `external:`, `unresolved:`).
- Several statements on one edge are merged by one order-independent rule: an
  import is a value (runtime) dependency when any statement is; its
  representative statement is the strongest runtime coupling (a value import,
  then static, `require`, side-effect, dynamic, then the earliest line); every
  distinct specifier that resolved to the target is kept (`specifiers`, when
  more than one). A name declared locally and exported is exported, with its
  declaration's kind and line.
- A barrel's named re-exports are tried before its `export *` re-exports.
