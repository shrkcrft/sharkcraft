/**
 * Names why reading or parsing a caller-named file failed, as fixed text: never the exception
 * message, which can echo the file's content (a JSON parse error quotes the first bytes).
 */
export function fileFailureClass(e: unknown): 'not found' | 'not readable' | 'not valid JSON' {
  if (e instanceof SyntaxError) return 'not valid JSON';
  return (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? 'not found' : 'not readable';
}
