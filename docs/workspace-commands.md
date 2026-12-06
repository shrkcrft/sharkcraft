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

## What each manager runs

| Request | npm | pnpm | Yarn | Bun |
|---|---|---|---|---|
| script `S` with arguments | `npm run S -- ARGS` | `pnpm run S ARGS` | `yarn run S ARGS` | `bun run S ARGS` |
| package binary `B` | `npm exec --no -- B ARGS` | `pnpm exec B ARGS` | `yarn exec B ARGS` | `bun x B ARGS` |
| script in workspace member `N` | `npm run S --workspace N -- ARGS` | `pnpm --filter N run S ARGS` | `yarn workspace N run S ARGS` | `bun run --filter N S ARGS` |
| install | `npm install` | `pnpm install` | `yarn install` | `bun install` |
| frozen install | `npm ci` | `pnpm install --frozen-lockfile` | `yarn install --frozen-lockfile` (Berry: `--immutable`) | `bun install --frozen-lockfile` |

A binary under Yarn Plug'n'Play (`.pnp.cjs`) cannot be looked up in
`node_modules/.bin`: the command is printed with `binary: "unverified"`, never
suppressed. A binary is searched from the command's `cwd` up to the workspace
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

## Who prints what

| Printer | How it gets the commands |
|---|---|
| task packet, review packet, plan simulation, changes summary | `resolveVerificationCommands`: pipeline gates, then `verificationCommands[]` of the config, then the caller's defaults. `<pm-run>` / `<pm>` and `<gate:…>` tokens are expanded by the builder. |
| impact, tests impact, impact engine (`validationScope`) | the repository's `test` / `typecheck` scripts; the impact engine receives the resolver by injection (it sits below `inspector`) |
| delegate, agent contract, orchestration, handoff, plan review, move plan, codemod, task decomposition | `expandGatePlaceholders` over text that names a gate: `<gate:test>`, `<gate:typecheck>`, `<gate:build>`, `<gate:install>`, `<gate:release-preflight>` |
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
project a path belongs to: the nearest ancestor directory with a
`project.json`, else a `package.json` other than the root's. A directory with
both is one project, named by `project.json`'s `name`, then `package.json`'s.
A file under none belongs to the workspace root. Test impact and the command
builder use it.
