/**
 * Reserved package for shared bits that legitimately need to live across
 * multiple packages without belonging to any one of them. Intentionally
 * kept minimal — do not dump utilities here when @shrkcrft/core fits.
 */
export const SHARKCRAFT_VERSION = '0.1.0-alpha.32';

export { runGitLines, type IGitLinesResult } from './run-git-lines.ts';
export { isSafeGitRevision } from './git-revision.ts';
export { callerShellWord, quotePosixArg, renderPosixCommand } from './posix-quote.ts';
export { shellCommentLines } from './shell-comment-lines.ts';
export { quoteIfUnprintable } from './quote-if-unprintable.ts';
export { escapeUnsafeTextChars, hasUnsafeTextChar } from './unsafe-text.ts';
