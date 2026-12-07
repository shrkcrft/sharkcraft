/**
 * The ledger of literal `bun …` command strings that are NOT commands for the
 * target workspace (V3.7). Every other command SharkCraft prints for a
 * repository comes from `buildWorkspaceCommand` (or a `<gate:…>` /
 * `<pm-run>` token the builder expands), so a new literal `bun …` string
 * outside this list fails `workspace-command-ledger.test.ts`, and an entry
 * whose string no longer exists fails it too.
 *
 * `needle` is an exact substring of the source line; `file` is relative to the
 * repository root.
 */
export enum LedgerReason {
  /** The string maintains SharkCraft itself (release, self-audit, build, bootstrap). */
  OwnMaintenance = 'own-maintenance',
  /** The string is a pattern the code RECOGNISES in other text; nothing is printed. */
  Recognition = 'recognition',
  /** The string is printed only because the target's own script already runs `bun test`. */
  TargetDeclaresBun = 'target-declares-bun',
  /** The string is history (the changelog): what a past release said. */
  History = 'history',
  /** The string names a command the agent must NOT run. */
  ForbiddenCommand = 'forbidden-command',
  /** The string is the builder's own spelling of a manager (the one authority for it). */
  BuilderSpelling = 'builder-spelling',
  /** Prose that mentions `bun` (a runtime name in a sentence or evidence text), not a command anyone is told to run. */
  Prose = 'prose',
  /** The preset is Bun-native by name: it is only chosen for Bun projects. */
  BunNativePreset = 'bun-native-preset',
}

export interface ILedgerEntry {
  readonly file: string;
  readonly needle: string;
  readonly reason: LedgerReason;
  readonly why: string;
}

const RELEASE_FLOW =
  "release flow: `release readiness` / `release smoke` are tool-maintenance verbs (surface audience), and `release:preflight` is SharkCraft's own script";

export const OWN_MAINTENANCE_COMMAND_LEDGER: readonly ILedgerEntry[] = [
  // — SharkCraft's own maintenance —
  { file: 'packages/inspector/src/self-audit.ts', needle: "'bun run compat:node'", reason: LedgerReason.OwnMaintenance, why: '`self audit` maintains SharkCraft; compat:node is its script' },
  { file: 'packages/inspector/src/upgrade-advisor.ts', needle: "'bun x tsc -p tsconfig.base.json --noEmit'", reason: LedgerReason.OwnMaintenance, why: 'inside the `detectSharkcraftRepo` branch: SharkCraft upgrading itself' },
  { file: 'packages/inspector/src/upgrade-advisor.ts', needle: "'bun test'", reason: LedgerReason.OwnMaintenance, why: 'inside the `detectSharkcraftRepo` branch: SharkCraft upgrading itself' },
  { file: 'packages/inspector/src/release-readiness.ts', needle: 'Run `bun run release:preflight`', reason: LedgerReason.OwnMaintenance, why: '`release readiness` is a tool-maintenance verb' },
  { file: 'packages/inspector/src/release-readiness.ts', needle: "'bun run release:preflight',", reason: LedgerReason.OwnMaintenance, why: '`release readiness` is a tool-maintenance verb' },
  { file: 'packages/inspector/src/release-readiness.ts', needle: "'bun x tsc -p tsconfig.base.json --noEmit → clean'", reason: LedgerReason.OwnMaintenance, why: "SharkCraft's own release checklist" },
  { file: 'packages/inspector/src/release-readiness.ts', needle: "'bun test → all green'", reason: LedgerReason.OwnMaintenance, why: "SharkCraft's own release checklist" },
  { file: 'packages/inspector/src/release-readiness.ts', needle: "'bun run release:preflight → all required steps passed'", reason: LedgerReason.OwnMaintenance, why: "SharkCraft's own release checklist" },
  { file: 'packages/inspector/src/healing-plan.ts', needle: "cmds.push('bun run release:preflight')", reason: LedgerReason.OwnMaintenance, why: RELEASE_FLOW },
  { file: 'packages/inspector/src/agent-orchestration.ts', needle: "'bun run release:preflight'", reason: LedgerReason.OwnMaintenance, why: RELEASE_FLOW },
  { file: 'packages/inspector/src/compliance-profiles.ts', needle: "'bun run release:preflight'", reason: LedgerReason.OwnMaintenance, why: RELEASE_FLOW },
  { file: 'packages/inspector/src/role-views.ts', needle: "      'bun run release:preflight',", reason: LedgerReason.OwnMaintenance, why: RELEASE_FLOW },
  { file: 'packages/inspector/src/role-views.ts', needle: "commands.push('bun run release:preflight')", reason: LedgerReason.OwnMaintenance, why: RELEASE_FLOW },
  { file: 'packages/inspector/src/acceptance-replay.ts', needle: "command: 'bun run release:preflight'", reason: LedgerReason.OwnMaintenance, why: 'gate fired by changes to SharkCraft\'s own generator and `scripts/release*`' },
  { file: 'packages/inspector/src/pack-release-check.ts', needle: '`bun run packages/inspector/src/__tests__/load-pack.ts <file>`', reason: LedgerReason.OwnMaintenance, why: "reproduces a pack load failure with SharkCraft's own test loader (a path inside SharkCraft's checkout)" },
  { file: 'packages/cli/src/commands/release.command.ts', needle: '`bun run release:smoke-test`', reason: LedgerReason.OwnMaintenance, why: '`release smoke` delegates to SharkCraft\'s own script' },
  { file: 'packages/cli/src/commands/dashboard.command.ts', needle: "'Dashboard assets not built. Run `bun run dashboard:build` to build them", reason: LedgerReason.OwnMaintenance, why: "SharkCraft's own dashboard build" },
  { file: 'packages/cli/src/commands/dashboard.command.ts', needle: "'Dashboard assets not built. Run `bun run dashboard:build` first.", reason: LedgerReason.OwnMaintenance, why: "SharkCraft's own dashboard build" },
  { file: 'packages/cli/src/commands/runtime.command.ts', needle: '`bun run compat:node --runtime --build`', reason: LedgerReason.OwnMaintenance, why: "SharkCraft's own compat:node script" },
  { file: 'packages/cli/src/commands/packs-new.ts', needle: '`bun run shrk packs test ...`', reason: LedgerReason.OwnMaintenance, why: 'says how to run SharkCraft itself under Bun (its own runtime requirement)' },
  { file: 'packages/cli/src/bootstrap/unlinked-workspace-dependency.ts', needle: 'run \\`bun install\\` in ${toolRoot}', reason: LedgerReason.OwnMaintenance, why: "the tool's OWN install is broken (exit 70); toolRoot is SharkCraft's checkout" },
  { file: 'packages/mcp-server/src/bootstrap/unlinked-workspace-dependency.ts', needle: 'run \\`bun install\\` in ${toolRoot}', reason: LedgerReason.OwnMaintenance, why: "the tool's OWN install is broken; toolRoot is SharkCraft's checkout" },

  { file: 'packages/inspector/src/agent-contract.ts', needle: "out.push('bun publish')", reason: LedgerReason.ForbiddenCommand, why: 'a release / migration contract lists publish commands the agent must not run' },
  { file: 'packages/inspector/src/expand-package-manager-placeholders.ts', needle: "return 'bun run';", reason: LedgerReason.BuilderSpelling, why: 'the run-prefix table of the builder\'s placeholder expansion' },
  { file: 'packages/inspector/src/demo-package.ts', needle: 'Replace `bun` with your runtime', reason: LedgerReason.Prose, why: 'a sentence in the demo package README' },
  { file: 'packages/workspace/src/profile-detector.ts', needle: "'bun runtime detected via deps or framework signal'", reason: LedgerReason.Prose, why: 'evidence text of the HasBun profile' },

  { file: 'packages/inspector/src/build-workspace-command.ts', needle: "return frozen ? ['bun', 'install', '--frozen-lockfile'] : ['bun', 'install'];", reason: LedgerReason.BuilderSpelling, why: 'the builder\'s own argv for a Bun install: THE place a manager is spelled' },
  { file: 'packages/inspector/src/build-workspace-command.ts', needle: "return ['bun', 'run', script, ...rest];", reason: LedgerReason.BuilderSpelling, why: 'the builder\'s own argv for a Bun script' },
  { file: 'packages/inspector/src/build-workspace-command.ts', needle: "return ['bun', 'run', '--filter', name, script, ...rest];", reason: LedgerReason.BuilderSpelling, why: 'the builder\'s own argv for a Bun workspace member' },
  { file: 'packages/inspector/src/build-workspace-command.ts', needle: "return ['bun', 'x', bin, ...rest];", reason: LedgerReason.BuilderSpelling, why: 'the builder\'s own argv for a Bun binary' },
  { file: 'packages/dashboard/src/routes/compression.page.tsx', needle: 'SHRK_MCP_TABLE=1 bun run mcp', reason: LedgerReason.OwnMaintenance, why: 'the dashboard tells a reader how to start SharkCraft\'s own MCP server from its checkout' },
  { file: 'packages/presets/src/builtin/builtin-presets.ts', needle: "tags: ['bun', 'service']", reason: LedgerReason.BunNativePreset, why: 'the preset is for Bun projects by name' },

  // — patterns it recognises, never prints —
  { file: 'packages/cli/src/surface/resolve-command-string.ts', needle: "['bun', 'run', 'shrk']", reason: LedgerReason.Recognition, why: 'parses a command string that runs shrk through Bun' },
  { file: 'packages/cli/src/surface/resolve-command-string.ts', needle: "['bun', 'x', 'shrk']", reason: LedgerReason.Recognition, why: 'parses a command string that runs shrk through Bun' },
  { file: 'packages/cli/src/surface/resolve-command-string.ts', needle: "['bun', 'packages/cli/src/main.ts']", reason: LedgerReason.Recognition, why: 'parses a command string that runs SharkCraft from its checkout' },
  { file: 'packages/cli/src/surface/resolve-command-string.ts', needle: "['bun', './packages/cli/src/main.ts']", reason: LedgerReason.Recognition, why: 'parses a command string that runs SharkCraft from its checkout' },
  { file: 'packages/cli/src/surface/resolve-command-string.ts', needle: "new Set(['bun', 'npm', 'pnpm', 'yarn'])", reason: LedgerReason.Recognition, why: 'the package-manager heads the command-string resolver knows' },
  { file: 'packages/cli/src/surface/spine-extractor.ts', needle: "new Set(['bun', 'npx', 'pnpm', 'yarn'])", reason: LedgerReason.Recognition, why: 'wrapper heads stripped when parsing a pipeline command' },
  { file: 'packages/inspector/src/pack-doctor.ts', needle: "['bun ', PackageManager.Bun]", reason: LedgerReason.Recognition, why: 'maps a literal command prefix in a pack to its manager (pack lint)' },
  { file: 'packages/inspector/src/rule-quality.ts', needle: "  'bun ',", reason: LedgerReason.Recognition, why: 'known-executable prefix list of the rule-quality lint' },
  { file: 'packages/inspector/src/workflow-simulation.ts', needle: '[/^bun |^npm |^node |^git /i', reason: LedgerReason.Recognition, why: 'classifies a command head as runs-shell' },
  { file: 'packages/cli/src/init/detected-block.ts', needle: "['bun test', 'jest', 'vitest', 'mocha']", reason: LedgerReason.Recognition, why: 'matches a script body the target already wrote' },
  { file: 'packages/cli/src/surface/resolve-command-string.ts', needle: "['bunx', 'shrk']", reason: LedgerReason.Recognition, why: 'parses a command string for the `shrk` verb chain' },
  { file: 'packages/cli/src/surface/resolve-command-string.ts', needle: "  'bunx',", reason: LedgerReason.Recognition, why: 'known-executable list of the command-string resolver' },
  { file: 'packages/inspector/src/pipeline-command-dictionary.ts', needle: "  'bunx',", reason: LedgerReason.Recognition, why: 'known-executable list' },
  { file: 'packages/inspector/src/command-safety-level.ts', needle: 'bun run|bun x|bunx', reason: LedgerReason.Recognition, why: 'strips a package-manager prefix off a `shrk` command' },
  { file: 'packages/pipelines/src/runtime/substitute-command-placeholders.ts', needle: "new Set(['npx', 'bunx', 'pnpx'])", reason: LedgerReason.Recognition, why: 'package runners recognised in a pack command as launching shrk; nothing is printed' },
  { file: 'packages/inspector/src/command-safety-level.ts', needle: '(?:bun|bunx|npm', reason: LedgerReason.Recognition, why: 'classifies a command head as runs-shell' },
  { file: 'packages/workspace/src/profile-detector.ts', needle: "hasScriptIncluding(pkg, 'bun test', 'bun:test')", reason: LedgerReason.Recognition, why: 'detects the HasBunTest profile from the target\'s scripts' },
  { file: 'packages/workspace/src/profile-detector.ts', needle: "'bun test script detected'", reason: LedgerReason.Recognition, why: 'evidence text of that detection' },
  { file: 'packages/workspace/src/workspace-profile-labels.ts', needle: "'uses bun test'", reason: LedgerReason.Recognition, why: 'label of the HasBunTest profile' },

  // — printed only when the target itself uses bun test —
  { file: 'packages/inspector/src/onboarding.ts', needle: "title: 'Run tests with `bun test`'", reason: LedgerReason.TargetDeclaresBun, why: 'emitted only for the HasBunTest profile (a script of the target runs `bun test`)' },
  { file: 'packages/inspector/src/onboarding.ts', needle: "'Tests are executed via `bun test`.", reason: LedgerReason.TargetDeclaresBun, why: 'emitted only for the HasBunTest profile, as above' },
  { file: 'packages/inspector/src/onboarding.ts', needle: "reason: 'bun test script detected'", reason: LedgerReason.TargetDeclaresBun, why: 'emitted only for the HasBunTest profile, as above' },

  // — the Bun-native preset —
  { file: 'packages/presets/src/builtin/builtin-presets.ts', needle: "description: 'Bun-native HTTP service starter", reason: LedgerReason.BunNativePreset, why: 'the preset is for Bun projects by name' },
  { file: 'packages/presets/src/builtin/builtin-presets.ts', needle: "'Bun-native HTTP service. Tests use bun test.'", reason: LedgerReason.BunNativePreset, why: 'the preset is for Bun projects by name' },
  { file: 'packages/presets/src/builtin/builtin-presets.ts', needle: "cliCommands: ['bun test tests/integration']", reason: LedgerReason.BunNativePreset, why: 'the preset is for Bun projects by name' },

  // — history —
  { file: 'packages/cli/src/commands/changelog-data.ts', needle: "'Round 13 (13.2 — a green build is a runnable build)", reason: LedgerReason.History, why: 'a past release note' },
  { file: 'packages/cli/src/commands/changelog-data.ts', needle: "'BEHAVIOUR CHANGE (round 13, 13.2 — `bun run build`", reason: LedgerReason.History, why: 'a past release note' },
  { file: 'packages/cli/src/commands/changelog-data.ts', needle: "'BEHAVIOUR CHANGE (round 13, 13.2 — new exit `70`)", reason: LedgerReason.History, why: 'a past release note' },
  { file: 'packages/cli/src/commands/changelog-data.ts', needle: "'Docs (round 13 review): `docs/claude-code.md`", reason: LedgerReason.History, why: 'a past release note' },
];
