import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * alpha.33 WP2 fixture: three workspace packages in a chain (p3 → p2 → p1),
 * file chains inside them, a symbol referenced across packages, a subtype, a
 * spec at the end of the chain and a package cycle-free chain.
 */
export function a33ImpactFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'shrk-a33-impact-'));
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo', private: true, workspaces: ['packages/*'] }),
    'packages/p1/package.json': JSON.stringify({ name: '@demo/p1', main: 'src/index.ts' }),
    'packages/p2/package.json': JSON.stringify({ name: '@demo/p2', main: 'src/index.ts' }),
    'packages/p3/package.json': JSON.stringify({ name: '@demo/p3', main: 'src/index.ts' }),
    'packages/p1/src/index.ts': "export function core() { return 1; }\nexport class Base {}\nexport { util } from './util';\n",
    'packages/p1/src/util.ts': 'export const util = 1;\n',
    'packages/p2/src/index.ts': "import { core } from '@demo/p1';\nexport const p2 = () => core();\n",
    'packages/p2/src/sub.ts': "import { Base } from '@demo/p1';\nimport { p2 } from './index';\nexport class Sub extends Base {}\nexport const s = p2;\n",
    'packages/p3/src/index.ts': "import { p2 } from '@demo/p2';\nexport const p3 = p2;\n",
    'packages/p3/src/deep.ts': "import { p3 } from './index';\nexport const deep = p3;\n",
    'packages/p3/src/deep.spec.ts': "import { deep } from './deep';\nexport const t = deep;\n",
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}
