import { callerShellWord } from '@shrkcrft/shared';

/**
 * One `--var name=value` argument of an example command. `name` and `value` come
 * from a template or pipeline definition (repo text), so the pair is ONE shell word;
 * with no value the placeholder `<value>` is printed after the quoted name, and a
 * pair that cannot be one word prints `"<name>=<value>"`.
 */
export function varArg(name: string, value: string | number | boolean | undefined): string {
  const flag = '--var';
  if (value === undefined) return `${flag} ${callerShellWord(name) ?? '"<name>"'}=<value>`;
  return `${flag} ${callerShellWord(`${name}=${String(value)}`) ?? '"<name>=<value>"'}`;
}
