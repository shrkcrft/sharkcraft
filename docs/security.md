# Security model

SharkCraft is designed for **local, trusted** project intelligence. It is not
a sandboxed evaluator and does not load remote knowledge. The boundaries below
are the guarantees you can rely on; everything else is treated like normal
local TypeScript code.

**Trust model (0.1.x).** Running `shrk` or `shrk mcp serve` executes the
repository's config and knowledge files and every installed package that
declares a `sharkcraft` field. It also takes environment variables from the
project's `.env` file (any variable not already set, and child processes such
as `git` and `node` inherit them), and the `git` commands it runs apply the
repository's own git configuration. Do not run it in an untrusted checkout.

## 1. Generation never escapes the project root

`@shrkcrft/generator` resolves every template-supplied target path through
`safeResolveTargetPath` in `@shrkcrft/core`. The rules:

| Input | Result |
|---|---|
| Empty / non-string path | rejected (`empty-path`) |
| Absolute path (`/etc/passwd`) | rejected (`absolute-path-rejected`) |
| Traversal that escapes root (`../../etc/passwd`) | rejected (`outside-project-root`) |
| Anything resolving inside the project root | allowed |

Rejected paths surface as `FileChangeType.Conflict` with a `reason` starting
with `Refused unsafe target path`. `shrk gen --write` refuses to write any
plan that has conflicts.

## 2. `shrk gen` is dry-run by default

Without `--write`, no files are touched. Even with `--write`:

- The plan must have **zero conflicts**.
- The default `OverwriteStrategy` is `Never`, so existing files are reported
  as conflicts unless the caller passes `--force` (an explicit, audited choice).
- The generator never deletes files in v0.1.

## 3. MCP tool inputs: partial runtime validation

The MCP server is stdio only. Some tools have a runtime (zod) input
schema (`packages/mcp-server/src/server/tool-input-validators.ts`); a call to
one of them with invalid input returns a structured error before the handler
runs. The other tools receive the arguments as sent, and their handlers coerce
or check the fields they use; not every tool input is schema-validated. Tools that turn a caller-supplied id into a path accept one directory or
file name only, and confine the path to the store they read from.

## 4. Config, knowledge files and packs are trusted local code

`shrk` and `shrk mcp serve` execute the repository's config
(`sharkcraft.config.ts`) and knowledge files (`sharkcraft/`), and every
installed package that declares a `sharkcraft` field (auto-discovered from
`node_modules`). They are imported with the standard module loader, exactly
like `vite.config.ts`, `eslint.config.js`, or `nx.json`, and they execute during
load. `shrk mcp serve` does this at start, before any tool call, and MCP tools
load the repository's configuration and discovered packs' contributions (the
0.1.x trust model). The project's `.env` file sets any environment variable
that is not already set, for `shrk` and the processes it starts, and `git`
runs with the repository's git configuration. Do not run `shrk` or
`shrk mcp serve` in an untrusted checkout.

- **Yes:** files and packages chosen by the repo's maintainers.
- **No:** content downloaded from elsewhere, content checked into the repo by
  an untrusted contributor without review, anything you wouldn't run in CI.

If a repo's `sharkcraft/` files are untrusted, you shouldn't run any other
build tool against the repo either.

See `docs/knowledge-loading.md` for the loader's exact behavior.

## 5. Network use

The CLI and MCP server never fetch knowledge over the network. Network calls
happen only in these places:

- `@shrkcrft/ai`, when the user runs `shrk ask` or `shrk smart-context`: an
  Ollama daemon (`OLLAMA_HOST`/`OLLAMA_PORT`), or, when selected explicitly with
  `--provider` or `AI_PROVIDER` (the variable can come from the environment or a
  `.env` file in the project), the hosted Claude or Gemini API with the
  matching API key. The default `auto` chain is local only
  (llama.cpp, then Ollama). When `LLAMACPP_MODEL_PATH` is set, inference runs
  in-process.
- Embeddings: the `smart_context_bundle` MCP tool and the CLI semantic index
  may download an embedding model from the Hugging Face Hub and write a model
  cache on first use.

## 6. Shell execution

Templates are typed functions that return file contents; they cannot exec.

Commands that run configured commands use a shell: `shrk apply --validate` and
`shrk dev validate` run the commands from `sharkcraft.config.ts
verificationCommands[]` (with `trusted !== false`), plus any explicit
`--command` flag. Pack-contributed verification commands are **never** auto-run
unless `--allow-pack-commands` is passed (and even then v1 currently ignores it
— the flag is reserved for a future feature). `shrk checks run --execute` runs commands
declared by packs; use it only with packs you trust.

SharkCraft spawns `git` with an argument list, not through a shell.

## 7. Imports

`shrk import` parses external rule files (AGENTS.md / CLAUDE.md /
`.cursor/rules`) into **draft** TypeScript modules. By default the command
shows a preview only. With `--write` it writes the draft to
`sharkcraft/imports/<format>-import.draft.ts` — never directly into the
active knowledge files. `shrk import <format> --populate --write` writes active
knowledge files. Review what it writes before committing it.

## 8. Pack signing (HMAC-SHA256)

Packs can be signed with an HMAC secret distributed out-of-band:

- Producer: `shrk packs sign <pack-dir> --key-id ... --verify-after-sign`.
- Consumer: `shrk packs verify --required` or
  `shrk packs doctor --require-signatures`.

The HMAC is computed over the canonical JSON of the **entire manifest with
the `signature` field removed** (keys sorted recursively, `undefined` dropped,
array order preserved) — i.e. `schema`, `info`, `contributions`, and
`postInstallNotes` are all covered. Tampering with any of them invalidates the
signature.

Signed JSON manifests are read as data (no dynamic import). They give you
tamper detection on the manifest content. They do **not** sandbox the
TypeScript contribution files the manifest points at — those still load
under the trusted-local-config trust model from rule #4.

Guarantee level: pack signature verification is opt-in and is not an
integrity control against a tampered pack. Do not rely on it; trust a pack as
you trust its source.

**Dev signatures are not release-trusted.** `shrk packs sign --dev` marks the
signature `dev: true` and signs it with a **well-known, public** dev secret so
authors can iterate without the release secret. Because that secret is public,
a dev signature proves nothing about publisher identity. The verifier therefore
**rejects** a `dev: true` signature by default (`signatureStatus:
'dev-signature'`), *even if your own real secret is set*; it is only accepted
when you explicitly pass `--allow-dev-signature` (a local-only escape hatch,
which still fails a *tampered* dev signature). Under `--require-signatures` /
`--required`, a dev-signed pack fails the gate.

**`--required` fails closed when verification cannot run.** A genuinely signed
pack that cannot be checked because `SHARKCRAFT_PACK_SECRET` is unset reports
`signatureStatus: 'missing-secret'` and is treated as *unverifiable* — under
`--required` it FAILS and the verdict names the missing secret. The command
never prints "all signatures OK" unless every signed pack actually reached
`verified`. Freshness (`shrk packs doctor --signature-explain`) is likewise
not verification: a signature whose timestamp is merely newer than every
contribution file, with no HMAC check this run, is reported as
`present-unverified`, never `valid`.

For private/commercial packs:

- Distribute the signing secret only to trusted consumers.
- Set `--require-signatures` in CI so unsigned packs fail loudly.
- Add a `SECURITY.md` to every pack — see a published pack's `SECURITY.md`
  for an example of signing-key, rotation, and tamper-reporting docs.

## 9. Logging

The MCP server writes log lines to **stderr only** (so they don't interfere
with the JSON-RPC framing on stdout). Pass `--verbose` or set
`SHARKCRAFT_MCP_VERBOSE=1` to see lifecycle events.

Each CLI invocation appends one entry to `.sharkcraft/usage/commands.jsonl`
(local, never sent anywhere): the command path (the leading words up to the
first flag, so a positional argument such as free text is recorded), the exit
code, the duration, and the flag names (not flag values). Disable it with
`SHARKCRAFT_USAGE_DISABLED=1` or `usage.enabled: false` in the config.

## Out of scope (today)

- **Process-level sandboxing of generated content.** A malicious template
  could put arbitrary text inside a file; reading those files later still
  runs through your editor's normal trust path. Treat templates the same way
  you treat any code-mod tool.
- **Lockfile pinning of knowledge.** If `sharkcraft/` files import third-party
  npm packages, those packages run with full Node/Bun privileges at load time.
  Don't import unfamiliar packages into your knowledge files.

## Known limitations

- MCP tools may read files a caller names, including outside the project root;
  the server has your user's file access. Use it only with clients you trust.
- Pack signing: see section 8.
- Executable config and packs: see section 4.
- `shrk checks run --execute` runs commands declared by packs; use it only with
  packs you trust.
- Native dependencies run install scripts; releases carry no provenance
  attestation.

## Reporting a security issue

Report a suspected vulnerability privately; do not open a public issue. See
[`SECURITY.md`](../SECURITY.md) for the channel and the supported versions.
