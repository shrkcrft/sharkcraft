# Differential fuzzers

Not shipped, not part of `bun test`, CI or `release:preflight`. The release checklist runs them by hand
on the release commit: `bun run fuzz:graph` (exit 0 = no divergence).

Both generate random TypeScript projects in a temp directory, build the graph index, apply random edits,
run an incremental refresh (`GraphRefreshMode.Changed`) and compare the published snapshot (nodes, edges,
files) with a fresh full build (`buildGraphInMemory`) of the same tree. Any difference is a divergence:
the script prints the seed and the first differing rows, and exits 1.

- `graph-refresh-differential.ts`: mixed import/export forms (aliases, JSON, dynamic imports, directory
  and `.js` specifiers), add / delete / modify / rename.
- `graph-refresh-differential-b.ts`: leaf / barrel / consumer files with re-export chains (`export *`,
  named, default, namespace).

Options: `--from N` (first seed, default 1) and `--count M` (default 40). Each trial is seeded with
`from + i`, so `--from <seed> --count 1` reproduces a reported divergence.
Neither generator produces dot-file names: the known divergence for imports of dot-files (a release-note
limitation) is not exercised here.
