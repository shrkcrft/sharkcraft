/**
 * A cooperative deadline for the graph's writers and freshness walk. Work is
 * checked between its uninterruptible units (one directory listing, one file's
 * parse, one store file's write); past the deadline the work stops and nothing
 * is published. The overshoot is the longest unit, measured, not guaranteed.
 */
export class GraphDeadlineExceeded extends Error {
  constructor(public readonly phase: string) {
    super(`graph deadline exceeded during ${phase}`);
    this.name = 'GraphDeadlineExceeded';
  }
}

/** Absolute epoch ms, or undefined for no deadline. */
export type GraphDeadline = number | undefined;

export function checkGraphDeadline(deadline: GraphDeadline, phase: string): void {
  if (deadline !== undefined && Date.now() >= deadline) throw new GraphDeadlineExceeded(phase);
}

export function isGraphDeadlineExceeded(err: unknown): err is GraphDeadlineExceeded {
  return err instanceof GraphDeadlineExceeded || (err as { name?: unknown } | null)?.name === 'GraphDeadlineExceeded';
}
