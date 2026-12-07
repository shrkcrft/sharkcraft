#!/usr/bin/env node
import { MCP_HTTP_REMOVED_MESSAGE } from './server/http-transport-removed-message.ts';
import { startMcpServer, type StartMcpServerOptions } from './server/create-mcp-server.ts';

function extractFlag(argv: readonly string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === `--${name}`) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) return next;
      return undefined;
    }
    if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
  }
  return undefined;
}

function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

const argv = process.argv.slice(2);
const verbose = hasFlag(argv, 'verbose') || process.env.SHARKCRAFT_MCP_VERBOSE === '1';
const watch = hasFlag(argv, 'watch');
if (hasFlag(argv, 'http') || extractFlag(argv, 'port') !== undefined || extractFlag(argv, 'host') !== undefined) {
  process.stderr.write(`${MCP_HTTP_REMOVED_MESSAGE}\n`);
  process.exit(2);
}
const cliCwd = extractFlag(argv, 'cwd');
const opts: StartMcpServerOptions = {
  cwd: cliCwd,
  verbose,
  watch,
};

startMcpServer(opts).catch((e) => {
  process.stderr.write(`[mcp] fatal: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
