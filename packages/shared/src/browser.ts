/**
 * The browser-safe entry of `@shrkcrft/shared`: only the pure shell-quoting
 * helpers, none of the modules that import `node:*`. The dashboard (a Vite
 * bundle) imports `@shrkcrft/shared/browser`, so a command it shows for copying
 * goes through the same quoting authority as every CLI and MCP hint.
 */
export { callerShellWord, quotePosixArg, renderPosixCommand } from './posix-quote.ts';
