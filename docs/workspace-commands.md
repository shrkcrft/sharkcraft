# Commands for the workspace

SharkCraft prints commands for the repository it is pointed at: the test
command in a task packet, the gates of a review packet, the install step of a
CI file. Every one of them is built for **that repository's package manager**
by one builder, `buildWorkspaceCommand` (`@shrkcrft/inspector`). A command is
never copied from SharkCraft's own habits.

What the builder guarantees:

- **Nothing invented.** A script must be in the `package.json` it would run
  from; a binary must be in `node_modules/.bin`. Otherwise no command is built
  and the printer says so: `test: nothing to run — package.json has no "test"
  script`.
- **Structured, then rendered.** A command is `{ cwd, argv, display,
  displayShell: "posix" }`. `display` is `cd <cwd> && <argv>`, quoted for a
  POSIX shell (`/bin/sh`, bash, zsh): a path with a space, quote, `$`, `;` or
  newline reads back as exactly `argv`. **On any other shell (cmd.exe,
  PowerShell) use `argv` and `cwd`**, not `display`.
- **Paths that look like options.** A path argument starting with `-` is
  written `./-name`. A path containing a newline is refused with its reason.
- **One authority for the manager.** `detectPackageManager`
  (`@shrkcrft/workspace`) reads the `packageManager` field, then the lockfiles.
  Two managers' lockfiles and no `packageManager` field is **ambiguous**: no
  command is printed, and the reason says to declare `packageManager`.
  Detection runs at the root SharkCraft was pointed at.
- **No evidence, no install.** With neither a `packageManager` field nor a
  lockfile, an install or frozen install is refused (`no lockfile or
  packageManager field`), and a CI scaffold is refused with it. Running a
  `package.json` script needs no lockfile, so scripts, binaries and members
  fall back to **npm** (npm runs the repository's scripts as they are). A
  profile signal such as `has-bun` (a dependency on `bun` or `@types/bun`) is
  not evidence of the manager and changes nothing.
- **Safe names.** A workspace member's name must be a valid package name (an
  optional `@scope/`, then letters, digits, `-`, `.`, `_`, `~`, not starting
  with `.`, `_` or `-`, not ending with `.`; legacy upper-case names are
  admitted). Anything else (`--dir=x`, `...`, a newline) is refused. The member
  is selected with `--filter=<name>` (pnpm) or `--workspace=<name>` (npm). A
  script name never starts with `-`, and a newline or other control character
  in ANY element of a command is refused.

## What each manager runs

| Request | npm | pnpm | Yarn | Bun |
|---|---|---|---|---|
| script `S` with arguments | `npm run S -- ARGS` | `pnpm run S ARGS` | `yarn run S ARGS` | `bun run S ARGS` |
| package binary `B` | `npm exec --no -- B ARGS` | `pnpm exec B ARGS` | `yarn exec B ARGS` | `bun x B ARGS` |
| script in workspace member `N` | `npm run S --workspace=N -- ARGS` | `pnpm --filter=N run S ARGS` | `yarn workspace N run S ARGS` | `bun run --filter N S ARGS` |
| install | `npm install` | `pnpm install` | `yarn install` | `bun install` |
| frozen install | `npm ci` | `pnpm install --frozen-lockfile` | `yarn install --frozen-lockfile` (Berry: `--immutable`) | `bun install --frozen-lockfile` |

A binary under Yarn Plug'n'Play (`.pnp.cjs`) cannot be looked up in
`node_modules/.bin`: the command is returned with `binary: "unverified"` and
its `display` ends with the comment `# binary not verified: …`, so every
printer shows the mark; it is never suppressed. A binary is searched from the command's `cwd` up to the workspace
root.

## Support levels

| Manager | Construction (the strings above) | Execution (each printed command run in a fixture) |
|---|---|---|
| npm 10 | tested | **verified** (script with arguments, binary, workspace member) |
| Bun 1.3 | tested | **verified** (same three) |
| pnpm | tested | not run: pnpm is not installed where the suite runs |
| Yarn | tested | not run: Yarn is not installed where the suite runs |

pnpm and Yarn are **construction-tested only**: the strings follow each
manager's documented syntax and are pinned by tests, but no suite run has
executed them. The execution tests skip a manager that is not installed rather
than pass for it.

## Packs and CI runtimes

- A pack's rebuild command (`shrk doctor`, `shrk packs doctor`) is the pack's own
  `build` script, built by the builder with the pack directory as the workspace:
  the pack's own `package.json` and lockfile decide the manager, and the script
  must exist. It is a quoted `cd <pack> && …` line. The same goes for the install
  hint in a pack type-check note.
- `shrk packs new` scaffolds an npm package by SharkCraft's own convention (it
  writes the `package.json`, with no lockfile yet), so its README and its "Next"
  steps name npm; the output directory is quoted for the shell.
- A CI scaffold on Bun uses `packageManager: bun@x` when the repository pins it;
  otherwise `1.2.0` for a text `bun.lock` (Bun reads it from 1.2) and `1.1.0`
  otherwise. Node-based scaffolds default to Node 22.

## What is built and checked, and what is passed through

- **Built and checked by the builder:** commands for a script of
  `package.json` (the script must exist), a binary in `node_modules/.bin`, a
  workspace member's script, an install; a configured command that is exactly
  one `<gate:…>` token; and a `<pm-run> <script>` / `<pm> run <script>`
  template, whose script is looked up in `package.json` (a missing one prints
  `nothing to run — package.json has no "<script>" script`, never the command).
- **Whole text only:** a configured command is treated as built (or as a
  `shrk …` verb) only when its whole text has that shape and its arguments are
  plain words: single spaces, no quote, `$`, backtick, `;`, `&`, `|`,
  redirection, glob, tab or newline. A checked-looking prefix with anything
  after it (`<pm-run> test && …`, `shrk doctor; …`, `<gate:test> | …`) is
  configured text and is marked as below. One exception: when that text starts
  with `<pm-run> <script>` / `<pm> run <script>` and the repository has no such
  script, it is dropped with the same `nothing to run` line, tail or not.
- **Pack text in a generated script:** a command text with a line break
  (`\n`, `\r`, U+2028, U+2029, `\v`, `\f`) is never printed as a command: it
  is dropped with a `nothing to run` line, because a not-checked mark after its
  last line would leave the earlier lines live and unmarked. That line names
  the raw text; a text with a control character or line break is shown
  JSON-quoted. Every script printer (`playbooks script`, `pipelines script`)
  writes each line of a comment with its own `# `, so text a pack supplies for
  a comment (reasons, titles, descriptions, notes) cannot start a live script
  line. A playbook's title and description, and a pipeline's agent-step echo,
  are printed as quoted `echo` words, never expanded by the shell. A command
  that a pack does supply and that the repository can run is, of course, a
  live line of the script: that is what the script is for.
- **Caller text in a hint command:** a task, query, intent, path or reason that
  a caller (an MCP client or a CLI user) supplies and that a printed command
  carries (`next`, `followUpCommands`, `cliCommand`, a hint or a `$ …` line)
  goes through `callerShellWord` from `@shrkcrft/shared`: one single-quoted
  POSIX word, so `$(…)`, backticks, `"` and `\` stay literal. It returns `null`
  for text with a line break or another unsafe character (control, bidi,
  invisible), for text that starts with `-` (an option to the program), for
  the empty string (it would print an empty argument) and for text with a
  backtick (hints sit in markdown code spans, and a backtick closes the span). The
  printer then writes the literal placeholder `"<task>"` (or `"<query>"`,
  `"<path>"`), and a writing command is left out, its field absent, with a reason
  where the output has a field for one. A writing command is one with `--apply`,
  `--write`, `--write-preview`, `--write-plan` or another writing flag, and every
  `shrk apply …` (apply is a writing verb). The `Reuse: "…"` style headers that echo the
  user's own input are not commands and are unchanged.
- **Configured text, passed through and marked:** any other command from
  `sharkcraft.config.ts` `verificationCommands[]`, a pack's pipeline steps or a
  knowledge entry's action hints (`make verify`, `nx build app`, `<pm> test`) is
  not built or checked by SharkCraft. It is printed with the comment
  `# not checked: configured text, not built by shrk`, and where the data has a
  field for it (the task packet's `verificationNotChecked`) it carries
  `not-checked`. A `shrk …` verb is neither: it is not a workspace command. (Scope: this marking applies on the surfaces that tell a reader to run a command; a definition display shows plain text as written. The "Who prints what" table lists which is which.)

## Who prints what

| Printer | How it gets the commands |
|---|---|
| task packet, review packet, plan simulation, changes summary | `resolveVerificationCommands`: pipeline gates, then `verificationCommands[]` of the config, then the caller's defaults. `<pm-run>` / `<pm>` and `<gate:…>` tokens are expanded by the builder. |
| impact, tests impact, impact engine (`validationScope`) | the repository's `test` / `typecheck` scripts; the impact engine receives the resolver by injection (it sits below `inspector`) |
| agent contract, orchestration, handoff, plan review, move plan, codemod, task decomposition, constructs impact, validate-change, `start-here` | `expandGatePlaceholders` over text that names a gate: `<gate:test>`, `<gate:typecheck>`, `<gate:build>`, `<gate:install>`, `<gate:release-preflight>`. The command array holds commands only; reasons go to a sibling `*NothingToRun` field (and to separate lines in text output, never under a `$`). |
| pipelines (`get`, `plan`, `script`, `next`, `context`), knowledge action hints in `context`, `ask`, `task`, exports and the MCP tools, preset next-commands | `expandConfiguredCommand`, the one expansion path, applied to placeholder-bearing `<gate:…>` / `<pm-run>` / `<pm>` texts before they are printed. On a definition display, a text with no placeholder is the author's own and is printed as written. A script that cannot be run is a `# nothing to run — …` comment in a pipeline script. Placeholder-bearing texts are expanded wherever they are printed (`knowledge get`, `rules get`, the MCP knowledge and rule tools included). On every surface that tells a reader to RUN something EVERY command text is expanded, so plain pack text there is marked not-checked: the task packet (verification and action-hint commands), `context`, `ask`, `smart-context`, `test-runner`, `pipelines plan`, `context`, `script` and `next`, `rules relevant --ai`, the exported agent-actions list, and the MCP tools `get_action_hints`, `get_relevant_context`, `get_relevant_rules` (text and data), `create_pipeline_plan` and `get_pipeline_context`. Playbook step `commands` and `verificationCommands` (`expandPlaybookCommands`, with `all`) are run-this too: `playbooks runbook`, `playbooks preview`, `playbooks script` (text, `--json` and the written file) and the MCP tool `preview_playbook_script`; a text that cannot be built is a `nothing to run — <step> (<text>): <reason>` line (a `# nothing to run — …` comment in the script, a `nothingToRun` field in JSON), never under `$` or `?`. The definition displays show the stored entry: `pipelines get`, `knowledge get`, `rules get`, MCP `get_pipeline`, `get_knowledge`, `get_rule` and the knowledge resource expand placeholders in their text but print plain text as written, unmarked; their JSON (`--json`, MCP `data`) is the stored definition, placeholders included. The playbook definition displays (`playbooks get` / `list` / `recommend`, MCP `get_playbook` / `list_playbooks` / `recommend_playbooks`) return the stored playbook unchanged, placeholders included. In `context` text, an unbuildable knowledge hint is dropped without a "nothing to run" line (the task packet reports its verification gates). Without a workspace a placeholder is dropped, never printed raw. |
| recommend recipes, preset next-commands, contract templates | the same `<gate:…>` tokens, expanded where the workspace is known (`shrk recommend`, `shrk presets`, `shrk contract template`) |
| `shrk ci scaffold`, `shrk review scaffold`, the `shrk gate` scaffolds, bundle replay | `buildCiToolchain`: the manager's frozen install, the runtime setup (`setup-bun` for Bun, `setup-node` for the rest), and how the repository runs `shrk` (its `node_modules/.bin/shrk`, else its own `shrk` script) |

A gate with no script of the repository's own prints as
`<gate>: nothing to run — <why>` in the same list. In a CI scaffold, a
repository that cannot run `shrk` at all (no binary, no `shrk` script) or whose
manager is ambiguous gets **no file**, and the command exits `1` with the
reason.

## Which `bun …` strings remain

SharkCraft's own maintenance (release, self-audit, preflight, bootstrap), the
patterns it recognises in other text, the changelog and the Bun-native preset
keep literal `bun …` strings. They are listed with their reasons in
`packages/inspector/src/__tests__/own-maintenance-command-ledger.ts`; a test
fails for a literal `bun …` command outside that list and for a ledger entry
whose string is gone.

## Ownership

`resolveOwningProject(workspaceRoot, path)` (`@shrkcrft/workspace`) names the
project a path belongs to, in two passes: the nearest ancestor directory with a
`project.json`; only when there is none, the nearest with a `package.json` other
than the root's. So a `package.json` inside an Nx project does not take the
project's files. A directory with both is one project, named by
`project.json`'s `name`, then `package.json`'s.
A file under none belongs to the workspace root. A path that leaves the root,
including through a symlink (decided on real paths), has no owner. Test impact
(`impactedProjects`, `testProjects`, each spec's `project`) names projects through it.

## Test command templates (`testCommands`)

`testCommands[]` in the **local** `sharkcraft.config.*` says how the command that
runs a project's selected specs is written. SharkCraft never guesses a test
command: with no template there is no command (`uncommanded`). `renderTestCommands`
(`@shrkcrft/inspector`, a pure function) turns a project, its selected specs and
the templates into commands; `tests impact` prints them (`docs/test-impact.md`).

### The template

```ts
testCommands: [
  { id: 'vitest', executor: '@nx/vitest:test', scope: 'specs', cwd: 'project',
    argv: ['npx', 'vitest', 'run', '--reporter=json', '--outputFile={report}', '{spec}'] },
  { id: 'vitest-all', executor: '@nx/vitest:test', scope: 'project', cwd: 'project',
    argv: ['npx', 'vitest', 'run', '--reporter=json', '--outputFile={report}'] },
  { id: 'fallback', default: true, scope: 'project', cwd: 'project', argv: ['npm', 'test'] },
]
```

- `executor` (the Nx executor of the project's test target) **or** `default: true`.
- `scope`: `specs` runs the selected spec files; `project` runs the whole project.
- `cwd`: `workspace` (the root) or `project` (the project's root).
- `argv`: the program and its arguments, one element each. They are never joined
  and split again.

Placeholders (braces are reserved: there is no escape):

| Placeholder | Value |
|---|---|
| `{spec}` | one spec path, relative to the command's cwd; an element holding it is repeated once per spec (`--include={spec}` gives one option per spec) |
| `{project}` | the project's name |
| `{projectRoot}` | the project's root, relative to the command's cwd (`.` for `cwd: project`) |
| `{report}` | the path the command writes its machine-readable report to |

These are **configuration load errors**, as a mistyped `$use` is: two templates
for one executor (or the default) and scope; a repeated `id`; neither or both of
`executor` and `default`; an unknown or malformed placeholder; `{spec}` in the
program (`argv[0]`) or in a `project` template; a `specs` template with no
`{spec}` (it would not run the selection). The root config schema is strict, so
**alpha.32 refuses a configuration that holds `testCommands`**.

### Precedence

For a project's selected specs: the template for its executor and the `specs`
scope, then the `default` template of that scope, then none: `uncommanded` with
the reason `no-template`. A template of another scope is never substituted.

The executor of a project is `targets.test.executor` in its `project.json`. A
project owned by a `package.json` alone, a `project.json` with no such string (a
target Nx infers from a plugin, or written as `command`), and a `project.json`
that does not parse have none: only the `default` template applies.

### Too many specs for one command line

When the arguments of the `specs` command would exceed **30 000 bytes**
(UTF-8, one byte per element separator; under the 32 767-character Windows
limit, so far under the POSIX `ARG_MAX`), the `project`-scope template is used
with the same precedence and the command lists **every** selected spec in
`expectedSpecs`. With no `project` template the project is `uncommanded`
(`no-project-template`). The list is never shortened.

### Paths and the command

- A value that stands at the start of an element and begins with `-` is written
  `./-x.spec.ts`; a value attached to an option (`--include={spec}`) cannot
  become an option. A project name that would read as an option is refused.
- A newline or other control character in a value or in the command is refused
  (`unsafe-value`).
- A command is `{ project, cwd, argv, display, displayShell: "posix", scope,
  expectedSpecs, template, templateId, report, binary: "not-checked", confirmable,
  unconfirmableReason? }` (the one `ITestCommand` of the selection contract).
  `display` is `cd <cwd> && <argv>` quoted for a POSIX shell; on another shell
  use `argv` and `cwd`.
- `confirmable` is true only when the template writes `{report}`: a command
  without a report cannot be confirmed (`tests confirm` answers NOT VERIFIED),
  and carries an `unconfirmableReason`. Its `report` path is still assigned.
- A template's program is not looked up: `binary` is `not-checked`.

### Local configuration only

`testCommands` decides what the repository runs, so only the local config can
set it. A pack manifest key or contribution slot named `testCommands`,
`testCommand` or `testCommandFiles` (any case), a gate-plane element (wiring rule,
registry, …) that carries the key, and a preset that carries it are refused, not
merged: `resolveProjectConfig` reports each in `untrustedTestCommands` and in
`planeDiagnostics`, and a refused plane element or preset also appears in the
rejection channel (`packs contributions`).

### Containment, text and shells (test commands)

- A spec that is absolute, has a `..` segment or a backslash, or a project whose
  root is not inside the workspace root, gets no command (`unsafe-path`).
  Control characters include C0, DEL, C1, U+2028/2029 and the bidi controls
  (`unsafe-value`); the project name and executor are printed in reasons with
  those written as `\uXXXX`.
- `display` is for POSIX `sh`. An argument that starts with `=` is quoted (zsh
  expands `=cmd`). For any other shell, use `argv` and `cwd`.
- A preset cannot write the configuration: a `sharkcraft.config.*` name is
  reserved for the one generated config; preset files (`filesToCreate`, `docs`,
  `tasks`) must stay inside the sharkcraft directory (also by real path), two
  files with one target are refused (the later one), and no `sharkcraft.config.ts`
  is generated beside an existing `.js` / `.mjs` config. A refused file is in
  `plan.refused` and in the plan's warnings; it is never written.

### For the caller of `renderTestCommands` (`tests impact`)

- Number only the commands you print, `0, 1, 2, …` in print order, and pass each
  project's position as `commandIndex`; a project that comes back `uncommanded`
  consumes no index. The report is named `<index>.json`, so a fixed `0` would
  make projects collide. `reportPathFor` is asked for EVERY command (also one
  whose template writes no `{report}`) and must return an absolute path (a
  relative one is refused, `no-report-path`): `report` is always assigned, and
  `tests impact` makes it `attemptReportPath(attempt.dir, index)`.
- `expectedSpecs` and the `{spec}` repetition are deduplicated and sorted
  (code-unit order). `template` is the argv with `{report}` left as that text
  (what the selection id hashes); `templateId` is the template's `id`. The
  30 000-byte bound is measured on that `template` argv, never on the expanded
  report path, so which of the `specs` and `project` templates is chosen (and so
  the selection id) does not depend on where the attempt directory is.
- `collectUntrustedTestCommands` scans valid packs only. A refused `testCommands`
  is in `resolveProjectConfig(...).untrustedTestCommands` and `planeDiagnostics`;
  `tests impact` prints each refused entry on stderr (`plane: pack <name>:
  <where> ignored — <reason>`, the same line as `planeDiagnostics`) next to the
  commands, and carries them as `untrustedTestCommands` in its JSON.
