import type { ITestCommandTemplate } from './i-test-command-template.ts';
import { parseTestCommandArg } from './parse-test-command-arg.ts';
import { TestCommandPlaceholder } from './test-command-placeholder.ts';
import { TestCommandScope } from './test-command-scope.ts';

/** One problem with the `testCommands` list: where, and what. */
export interface ITestCommandTemplateProblem {
  /** Index into `testCommands`. */
  readonly index: number;
  readonly message: string;
}

/**
 * The cross-template and placeholder checks the field schema cannot express,
 * each a configuration load error (as a typo'd `$use` is):
 * - neither or both of `executor` / `default`;
 * - two templates for one executor (or the default) and scope; a repeated `id`;
 * - an unknown or malformed placeholder;
 * - `{spec}` in the program (the first element), in a `project` template, or
 *   missing from a `specs` template (it would run something other than the
 *   selection while claiming to run it).
 */
export function validateTestCommandTemplates(
  templates: readonly ITestCommandTemplate[],
): readonly ITestCommandTemplateProblem[] {
  const problems: ITestCommandTemplateProblem[] = [];
  const seenKeys = new Map<string, number>();
  const seenIds = new Map<string, number>();
  templates.forEach((t, index) => {
    const has = (m: string): void => void problems.push({ index, message: m });
    if ((t.executor === undefined) === (t.default === undefined)) {
      has(
        t.executor === undefined
          ? `testCommands[${index}] (${t.id}) names neither "executor" nor "default": true`
          : `testCommands[${index}] (${t.id}) names both "executor" and "default": it is one or the other`,
      );
    } else {
      const key = `${t.executor ?? '<default>'} ${t.scope}`;
      const first = seenKeys.get(key);
      if (first !== undefined) {
        has(
          `testCommands[${index}] (${t.id}) is a second template for ${t.executor !== undefined ? `executor "${t.executor}"` : 'the default'} and scope "${t.scope}" (the first is testCommands[${first}])`,
        );
      } else seenKeys.set(key, index);
    }
    const firstId = seenIds.get(t.id);
    if (firstId !== undefined) has(`testCommands[${index}] repeats id "${t.id}" (testCommands[${firstId}])`);
    else seenIds.set(t.id, index);

    let hasSpec = false;
    t.argv.forEach((arg, at) => {
      const parsed = parseTestCommandArg(arg);
      if (!parsed.ok) {
        has(`testCommands[${index}] (${t.id}).argv[${at}]: ${parsed.reason}`);
        return;
      }
      const usesSpec = parsed.parts.some(
        (p) => 'placeholder' in p && p.placeholder === TestCommandPlaceholder.Spec,
      );
      if (usesSpec) hasSpec = true;
      if (usesSpec && at === 0) has(`testCommands[${index}] (${t.id}).argv[0] is the program and cannot hold {spec}`);
    });
    if (t.scope === TestCommandScope.Project && hasSpec) {
      has(`testCommands[${index}] (${t.id}) has scope "project" and holds {spec}: a project template runs the whole project`);
    }
    if (t.scope === TestCommandScope.Specs && !hasSpec && t.argv.every((a) => parseTestCommandArg(a).ok)) {
      has(`testCommands[${index}] (${t.id}) has scope "specs" and no {spec}: it would not run the selected specs`);
    }
  });
  return problems;
}
