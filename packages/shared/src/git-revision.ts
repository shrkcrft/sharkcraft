/**
 * True when `rev` can be passed to git as a revision argument without being
 * read as an option or splitting into several arguments: non-empty, not
 * starting with `-` (an MCP client sending `--output=<file>` as a "ref" must
 * not make `git diff` write a file), no whitespace or control characters.
 * Ordinary revisions (`main`, `HEAD~5`, `origin/main`, a tag, a sha,
 * `a..b`) pass.
 */
export function isSafeGitRevision(rev: string): boolean {
  return rev.length > 0 && rev.length <= 512 && !rev.startsWith('-') && !/[\s\x00-\x1f\x7f]/.test(rev);
}
