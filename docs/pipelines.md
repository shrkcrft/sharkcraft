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
`<repo>/plans/<name>.json` is one word.

A value goes only into an **argument** (or a redirection target, `> <name>.log`)
of a simple command whose program name is one bare word, compared by its
basename (a version suffix such as `bash-5.2` ignored), that is not a shell
keyword, a bash, POSIX or zsh built-in that can run code (everything but
`echo`, `cd`, `pwd`, `true`, `false`, `:`; zsh's `print`, `noglob`, `emulate`
… included), a shell, or a command wrapper (`env`, `xargs`, `sudo`, `su`,
`nohup`, `nice`, `timeout`, `setsid`, `busybox`, `watch`, `taskset`,
`fakeroot`, …). Otherwise the command is left out, and named
as `nothing to run — <step>: not shown — <reason>: <command>` (a comment in a
script, `nothingToRun` in JSON and in `next --json`). The reasons:

- a value holds a line break, a tab, another control character, a format
  character or an invisible one (`hasUnsafeTextChar` in `@shrkcrft/shared`:
  C0, DEL, C1, `\p{Cf}` including every bidi control, the separators, lone
  surrogates and every default-ignorable code point; the emoji variation
  selectors U+FE00–U+FE0F are text);
- a word's first character comes from a value that begins with `-`
  (`--task <task>` with the task `--cwd=/etc`): the program would read it as
  an option. After a prefix (`--var name=<name>`, `--task=<task>`) it is text;
- the placeholder is in a word whose text the shell decides (`$`, `~`, a glob,
  a backslash, an unclosed quote, `$` / backtick / backslash inside `"…"`, a
  non-ASCII blank);
- the value would be the program name (also after an assignment word or a
  redirection, `2>&1 <x>`), part of an assignment word (`X=<x>`), or an
  argument of a program that is not a bare name (`"eval"`, `\env`) or that
  runs its arguments (`/usr/bin/env <x>`, `printf -v <x>`, `[ -v <x> ]`);
- the command is not a plain command line: it spans lines (a `\` continuation
  included), holds a here-document (`<<`), an arithmetic command (`((`), or a
  reserved word in command position (`if`, `{`, `!`, `time`, `[[`, `case` …),
  or a subshell or command substitution (an unquoted `(`, `)` or backtick:
  `$(…)`, `<(…)`, `>(…)`), which nests a command inside this one.

From an unquoted `#` (a comment) to the end of the command nothing is
substituted, and a placeholder with no value is left as written (`--task
"<task>"` when no task was given). A refused command of a skipped optional step
is not named.

**Limit, for pack authors:** the list of programs that run their arguments is
fixed and cannot be complete. A program outside it that parses an argument again as code or as a
command (`sh -c '… <task>'` inside quotes, `ssh host "… <repo>"`,
`find -exec <x>`, `npx <name>`, `node -e`) sees the value as code or as the
program to run. SharkCraft does not detect this; never put a placeholder there.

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
