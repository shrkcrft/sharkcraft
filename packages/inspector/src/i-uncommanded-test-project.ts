import type { TestCommandRefusalCode } from './test-command-refusal-code.ts';

/** A project that got no command, and why. Never an empty string where a command would be. */
export interface IUncommandedTestProject {
  readonly project: string;
  readonly code: TestCommandRefusalCode;
  readonly reason: string;
}
