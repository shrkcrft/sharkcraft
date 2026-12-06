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
