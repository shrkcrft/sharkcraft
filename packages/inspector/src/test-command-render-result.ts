import type { ITestCommand } from './tests-selection-contract.ts';
import type { IUncommandedTestProject } from './i-uncommanded-test-project.ts';

/** The commands of one project's selection, or why there are none. */
export type TestCommandRenderResult =
  | { readonly ok: true; readonly commands: readonly ITestCommand[] }
  | { readonly ok: false; readonly uncommanded: IUncommandedTestProject };
