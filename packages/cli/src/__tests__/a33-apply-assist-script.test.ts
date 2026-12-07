import { describe, expect, test } from 'bun:test';
import { buildApplyAssistScript } from '../commands/bundle.command.ts';

describe('bundle apply-assist script', () => {
  test('a skipped plan is logged by its name as one quoted word, never a literal ${name}', () => {
    const bundle = {
      id: 'b1',
      plans: [{ name: 'my plan', file: 'p.json', status: 'saved' }],
    } as never;
    const script = buildApplyAssistScript(bundle, [{ id: 'g', planNames: ['my plan'] }], ['my plan'], {
      validateAfterGroup: false,
      validateFinal: false,
    });
    expect(script).toContain("log 'SKIPPED my plan'");
    expect(script).not.toContain('${name}');
  });
});
