import type { TestCommandPlaceholder } from './test-command-placeholder.ts';

/** One piece of a parsed argv element: literal text, or a placeholder. */
export type ITestCommandArgPart =
  | { readonly text: string }
  | { readonly placeholder: TestCommandPlaceholder };
