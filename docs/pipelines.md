# Pipelines

A **pipeline** is a declarative AI development workflow. SharkCraft stores
pipelines as typed objects (`IPipelineDefinition`) and surfaces them through
the CLI and MCP. The pipeline runtime does NOT execute steps — it tells the
agent (or the human) **what** to do, **in which order**, **with which tools**.

## Why declarative?

Imperative orchestrators (CI runners, agent loops) make agents harder to
audit. A declarative pipeline lets the agent answer:

> "What's the next step for this task?"

…by retrieving a typed plan whose steps reference MCP tool names, CLI
commands, knowledge ids, and templates. The agent (or user) executes each
step, with humans in the loop where `humanReview: true`.

## Defining a pipeline

```ts
import { definePipeline } from '@shrkcrft/pipelines';

export const featureDev = definePipeline({
  id: 'feature-dev',
  title: 'Feature development',
  description: 'Context → plan → apply → verify.',
  tags: ['feature'],
  appliesWhen: ['create-feature'],
  inputs: [{ name: 'task', required: true }],
  steps: [
    {
      id: 'context',
      type: 'context',
      mcpTools: ['inspect_workspace', 'get_relevant_context'],
      cliCommands: ['shrk context --task "<task>" --max-tokens 4000'],
      required: true,
    },
    {
      id: 'plan',
      type: 'generation-plan',
      mcpTools: ['create_generation_plan'],
      cliCommands: ['shrk gen <templateId> <name> --dry-run --save-plan <plan.json>'],
      humanReview: true,
    },
    {
      id: 'apply',
      type: 'apply-plan',
      cliCommands: ['shrk apply <plan.json>'],
      humanReview: true,
    },
    {
      id: 'verify',
      type: 'command',
      cliCommands: ['bun x tsc -p tsconfig.json --noEmit', 'bun test'],
      required: true,
    },
  ],
});
```

Pipelines live under `sharkcraft/pipelines.ts` by default (configurable via
`pipelineFiles` in `sharkcraft.config.ts`).

## Step types

| Type | What |
|---|---|
| `context` | Build / load context — no side effects. |
| `agent` | Pure agent thinking, instruction-only. |
| `generation-plan` | Produce a dry-run plan (via MCP `create_generation_plan` or CLI `shrk gen --dry-run`). |
| `apply-plan` | Apply a previously-saved plan via the CLI. |
| `command` | Run a shell command. |
| `mcp-tool` | Call an MCP tool. |

Other fields:

- `required` (default true) — must succeed.
- `humanReview` — pause for human approval before continuing.
- `enabledWhen` — name of an input that must be truthy.
- `references` — knowledge entry / template / path-convention ids worth
  showing alongside the step.

## CLI

```bash
shrk pipelines list                                       # all pipelines
shrk pipelines get feature-dev                            # one pipeline
shrk pipelines context feature-dev --task "<task>"        # pipeline + context
shrk pipelines plan feature-dev --task "<task>"           # plan, no execution
```

### Caller values in commands

`plan`, `script`, `next` and the MCP tool `create_pipeline_plan` put the
caller's values (`<task>`, `<repo>`, `<pipelineId>`, `--var name=value` /
`inputs`) into a step's `cliCommands` as ONE quoted POSIX shell word each:
`--task "<task>"` with the task `add login` prints `--task 'add login'`, and
`<repo>/plans/<name>.json` is one word. Two rules decide whether a command
takes values at all:

1. **A plain command line.** One line, and outside single quotes nothing but
   plain characters (`A-Z a-z 0-9 _ @ % + = : , . / -`), blanks, `;`, `&`,
   `|`, redirections (`<`, `>`, `>>`, `>&`, `<&`, `>|`; not `&>`, which dash
   reads as `&` then `>`) and `"…"` parts
   without `$`, backtick or backslash. A backslash, `$`, a backtick, a glob
   (`*`, `?`, `[`), a brace, `~`, `!`, `(` / `)` (subshells, `$(…)`, `<(…)`),
   a here-document (`<<`), an unclosed quote or a non-ASCII blank makes the
   line not plain. On a plain line the words and simple commands SharkCraft
   reads are the ones a POSIX shell, bash or zsh reads.
2. **SharkCraft as the program.** A value goes only into an argument of a
   simple command whose program is `shrk` or `sharkcraft` (by basename,
   `./node_modules/.bin/shrk` included, or launched as `npx|bunx|pnpx shrk`,
   `bun run|x shrk`, `pnpm exec|dlx shrk`, `yarn run shrk`) or `cd`. Never
   into the program name, an assignment word (`X=<x>`), a redirection target
   (`> <name>.log`: the caller would choose the file written or read), any
   other program's arguments (`echo` included: zsh's and dash's `echo` read
   backslash escapes), the value of a SharkCraft option that runs it as a
   shell command (`--command` of `apply`, `dev` and `packs watch`). For a
   caller's value, also never: SharkCraft's command itself (the first
   positional, `shrk <x> …`), a path SharkCraft is known to load code from
   (the operand of `--cwd`, `--from`, `--contract`, `--consumer` or
   `--pack-paths`, or an argument of `migrate` or `packs`), or — in any
   argument of `shrk` or `cd` — a path outside the workspace (absolute,
   including `C:\` and `\\server` forms, starting with `~`, or with a `..`
   segment; judged on the value and on the whole word it builds, so `.<x>`
   with the value `.` is refused too — and so is a pack's own absolute or
   `..` prefix in a word that holds a caller value: write `<repo>/…`
   instead of `/tmp/<x>` or `../<x>`). The operand of a valued global option
   (`--cwd`, `--compress-type`, `--compress-query`) comes before the verb and
   is not the verb. The list of code-loading
   positions is NOT complete; the outside-path rule is what bounds the rest:
   a caller value can only name something inside the user's own workspace.
   So no list of programs that run their arguments has to be complete.

   `<repo>` (the project root) and `<pipelineId>` come from SharkCraft, not
   from the caller: a caller's `inputs` cannot replace them (nor `<task>`),
   and `<repo>` may stand after `--cwd`. Package-manager and
   build commands (`npx nx test <name>`, `npm run x -- <name>`, `git …`) take
   no caller value: write them without a placeholder, or leave the step to a
   `shrk` command.

A command that fails either rule, or whose value cannot be one safe word, is
left out and named as `nothing to run — <step>: not shown — <reason>:
<command>` (a comment in a script, `nothingToRun` in JSON and in
`next --json`). The value rules:

- a value holds a line break, a tab, another control character, a format
  character or an invisible one (`hasUnsafeTextChar` in `@shrkcrft/shared`:
  C0, DEL, C1, `\p{Cf}` including every bidi control, the separators, lone
  surrogates, every default-ignorable code point, U+2800 and U+FFFC; the emoji
  variation selectors U+FE00–U+FE0F are text);
- a word's first character comes from a value that begins with `-`
  (`--task <task>` with the task `--cwd=/etc`): the program would read it as
  an option. After a prefix (`--var name=<name>`, `--task=<task>`) it is text.

From an unquoted `#` (a comment) to the end of the command nothing is
substituted; a placeholder with no value is left as written (`--task
"<task>"` when no task was given); a line that takes no value is printed as
written, whatever it holds. A refused command of a skipped optional step is
not named.

**Limit, for pack authors:** the rules govern where a value can stand on the
line. What SharkCraft does with an argument word beyond the positions above is
that command's own meaning: a caller value in a path option (`--save-plan
<x>`, `--plan <x>`, `--out <x>`) chooses that file. Keep caller values out of
path positions, or prefix them with `<repo>/`. Inside the workspace the rule
does not stop a value naming any file (`package.json`, `.git/hooks/…`), and a
symlink inside the workspace that points out is followed like any path: the
workspace is the user's own, and a cloned untrusted repository is outside what
this rule protects. A value a pack pipes into, writes to, or `cd`s toward a program that
executes it (`echo <x> | sh`, `echo <x> > run.sh && sh run.sh`, `cd <x> && sh
install.sh`) is still the pack author's responsibility.

Descriptions and instructions are text: they get the values as given. The
text printers (`plan`, `next`, the `context` header) print them on one line,
JSON-quoted with escapes when they hold a line break or an unsafe character; a
script writes them as comment lines with such characters escaped.

## MCP tools

| Tool | What |
|---|---|
| `list_pipelines` | All registered pipelines + step counts. |
| `get_pipeline { id }` | One pipeline (full). |
| `get_pipeline_context { id, task, maxTokens?, scope? }` | Pipeline + token-budgeted context for the task. |

## Default pipelines (this release)

- **dogfood-target**: `context-only`, `feature-dev`, `safe-generation`, `unit-test`.
- Pack-contributed pipelines (e.g. for a layered monorepo) are surfaced
  alongside the built-ins.

## What pipelines are NOT (in v0.1)

- Not a CI/CD runner. SharkCraft does not execute steps.
- Not a workflow engine with retries, fan-out, fan-in.
- Not a place to store secrets, tokens, or environment.

Pipelines are meta-data the agent reads to follow a discipline. The actual
execution stays in the agent (for MCP-tool steps) and the user (for CLI
commands).
