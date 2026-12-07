import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SHRK_COMMAND_RUNNING_OPTIONS, SHRK_GLOBAL_VALUE_OPTIONS, substituteCommandPlaceholders } from '../runtime/substitute-command-placeholders.ts';
import { definePipeline, interpolatePipeline, PipelineStepType, renderPipelineScript } from '../index.ts';

function ok(command: string, values: Record<string, string>, trusted: ReadonlySet<string> = new Set()): string {
  const r = substituteCommandPlaceholders(command, values, trusted);
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.command;
}

function refused(command: string, values: Record<string, string>, trusted: ReadonlySet<string> = new Set()): string {
  const r = substituteCommandPlaceholders(command, values, trusted);
  if (r.ok) throw new Error(`not refused: ${r.command}`);
  return r.reason;
}

// The round trip runs the line in a shell: in an empty directory of its own, with no input and a time limit, so a
// regression that let a value through as syntax cannot touch the checkout or hang the run.
const sandbox = mkdtempSync(join(tmpdir(), 'shrk-subst-sh-'));
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

/** The words `/bin/sh` reads from `line`: a function `shrk` prints each of its arguments NUL-terminated. */
function shellWords(line: string): string[] {
  const define = 'shrk() { for a in "$@"; do printf \'%s\\0\' "$a"; done; }; ';
  const r = spawnSync('/bin/sh', ['-c', define + line], { encoding: 'utf8', cwd: sandbox, input: '', timeout: 5000 });
  expect(r.status).toBe(0);
  expect(readdirSync(sandbox)).toEqual([]);
  return r.stdout.split('\0').slice(0, -1);
}

const NOT_PLAIN = 'not a plain command line';
const NOT_ALLOWED = 'a value goes only into a shrk or cd command';

describe('substituteCommandPlaceholders', () => {
  test('a value is one quoted word, whatever the quoting the pack wrote around the placeholder', () => {
    expect(ok('shrk context --task "<task>"', { task: 'add login' })).toBe("shrk context --task 'add login'");
    expect(ok("shrk context --task '<task>'", { task: 'add login' })).toBe("shrk context --task 'add login'");
    expect(ok('shrk context --task <task>', { task: 'add login' })).toBe("shrk context --task 'add login'");
    expect(ok('shrk gen x --var name=<name>', { name: 'auth' })).toBe('shrk gen x --var name=auth');
    expect(ok('shrk gen x --var "name=<name>"', { name: 'a b' })).toBe("shrk gen x --var 'name=a b'");
    expect(ok('shrk apply <repo>/.sharkcraft/plans/<name>-pack.json', { repo: '/my repo', name: 'x' }, new Set(['repo']))).toBe(
      "shrk apply '/my repo/.sharkcraft/plans/x-pack.json'",
    );
  });

  test('the rest of the command is copied as written, unknown placeholders included', () => {
    expect(ok('shrk apply <plan.json> --verify && echo <doesNotExist> | cat', { task: 't' })).toBe(
      'shrk apply <plan.json> --verify && echo <doesNotExist> | cat',
    );
    expect(ok('shrk x <task>  # not checked: <task>', { task: 'a b' })).toBe("shrk x 'a b'  # not checked: <task>");
    expect(ok("shrk x \"x y\" '$HOME' <task>", { task: 'a b' })).toBe("shrk x \"x y\" '$HOME' 'a b'");
    expect(ok("shrk x '$HOME <task>'", { task: 'a b' })).toBe("shrk x '$HOME a b'");
    expect(ok('shrk x if <task>', { task: 'a b' })).toBe("shrk x if 'a b'");
    expect(ok('shrk x do <task>', { task: 'a b' })).toBe("shrk x do 'a b'");
    expect(ok('shrk\tx\t<task>', { task: 'a b' })).toBe("shrk\tx\t'a b'");
    expect(ok('shrk x <task> <constructor>', { task: 'a b' })).toBe("shrk x 'a b' <constructor>");
    expect(ok('shrk x <task> # <constructor> <toString>', { task: 'a b' })).toBe("shrk x 'a b' # <constructor> <toString>");
    expect(ok("shrk x '<constructor>' <task>", { task: 'a b' })).toBe("shrk x '<constructor>' 'a b'");
    // A line that takes no value is returned as it is, whatever it holds.
    for (const c of ['if true; then shrk doctor; fi', 'echo $HOME `date`', 'echo "<name>']) expect(ok(c, { name: 'a; b' })).toBe(c);
  });

  test('shell syntax in a value stays text: the shell reads the value back as one word', () => {
    const values = ['add login', "it's", 'a"b', '$(touch pwned)', '`id`', '; rm -rf x', '&& echo hi', '| cat', '$HOME', '*',
      'x -n', '', 'a\\b', '#x', '<task>x', '=cmd', '!!', '{a,b}', 'a b\u00a0c', 'wait...'];
    for (const v of values) {
      const line = ok('shrk x --task "<task>" end', { task: v });
      expect(shellWords(line)).toEqual(['x', '--task', v, 'end']);
    }
  });

  test('a value with a line break, a control, format or invisible character is refused, never shown', () => {
    for (const v of ['a\nshrk apply evil.json', 'a\rb', 'a\u0000b', 'a\u001bb', 'a\u0085b', 'a\u2028b', 'a\u202eb', 'a\u2066b',
      'a\u061cb', 'a\u200eb', 'a\u200fb', 'a\u200bb', 'a\u2060b', 'a\ufeffb', 'a\u{e0001}b', 'a\ud800b', 'a\udc00b', 'a\tb']) {
      const reason = refused('shrk context --task "<task>"', { task: v });
      expect(reason).toContain('control or invisible');
      expect(reason).not.toContain(v);
    }
    expect(ok('shrk context --task "<task>"', { task: 'a\u{1f600}b' })).toBe("shrk context --task 'a\u{1f600}b'");
  });

  test('a value that would open the word with "-" is refused; after a prefix it is text', () => {
    expect(refused('shrk context --task "<task>" --max-tokens 3', { task: '--cwd=/etc' })).toMatch(/option|loads code from/);
    expect(refused('shrk context --task <task>', { task: '-x' })).toContain('option');
    expect(refused('shrk apply <repo>/p.json', { repo: '-r' })).toContain('option');
    expect(refused("shrk context --task '<task>'", { task: '-x' })).toContain('option');
    expect(refused('shrk context --task "<task>"', { task: '-x' })).toContain('option');
    // An empty value before it does not hide where the word's first character comes from.
    expect(refused('shrk x "<a>"<task>', { a: '', task: '-x' })).toContain('option');
    expect(refused('shrk x <a><b>', { a: '', b: '-x' })).toContain('option');
    expect(refused("shrk x '<a>''<b>'", { a: '', b: '-x' })).toContain('option');
    expect(refused('shrk "<a>"<b>', { a: '', b: '--cwd=/etc' })).toMatch(/option|loads code from/);
    expect(ok('shrk y "x<task>"', { task: '-a' })).toBe('shrk y x-a');
    expect(ok('shrk gen x --var name=<name>', { name: '-x' })).toBe('shrk gen x --var name=-x');
    expect(ok('shrk context --task=<task>', { task: '-x y' })).toBe("shrk context '--task=-x y'");
  });

  test('a line that is not a plain command line takes no value', () => {
    const cases = [
      // more than one line
      'cat <<EOF\nTask: <task>\nEOF', 'shrk x\r<task>', 'shrk x\r--task "<task>"', 'shrk x\u000b<task>', 'shrk x\u000c<task>',
      'shrk x\u2028<task>', 'shrk "a\u2029b" <task>', 'echo "a\nb" <task>', 'shrk doctor\n<tool>',
      // here-documents and strings
      'cat <<<<task>', 'shrk x <<< "<task>"',
      // subshells and substitutions
      'echo $(( 1 + <task> ))', 'eval $(q) x <task>', 'eval >(q) x <task>', 'eval <(q) x <task>', 'eval `q; q ` x <task>',
      '(cd x && shrk y <task>)', 'shrk x $(date) <task>', 'shrk x) y <task>', '(<task>)', 'case x in x) shrk x <task>;; esac',
      // escapes, expansions, globs, braces, history, non-ASCII blanks
      'eval a\\;b y <task>', "eval 'a'\\;b y <task>", 'eval ${x:-a;b y} z <task>', 'echo $HOME/<task>', 'echo ~/<task>',
      'echo "$X <task>"', 'echo <task>*', 'echo <task>?', 'echo [a]<task>', 'echo \\"<task>\\"', 'echo <task>\\;', 'echo "`<task>`"',
      'echo "\\<task>"', '{ shrk x <task>; }', 'shrk x <task>; }', '! shrk x <task>', '[[ <task> -eq 1 ]]', 'shrk\u00a0<task>',
      'shrk x\u00a0<task>', 'echo {a,b} <task>',
      // unclosed quotes
      'echo <task>"abc', "echo <task>'abc",
    ];
    for (const c of cases) expect(refused(c, { task: 'x', tool: 'rm' })).toContain(NOT_PLAIN);
  });

  test('a value is never the program name or part of an assignment word', () => {
    for (const c of ['<tool> run', 'shrk doctor && <tool> run', 'shrk doctor; <tool>', 'shrk doctor | <tool>', 'A=1 <tool>',
      '_X=1 <tool>', '>out <tool>', '2>out <tool> x', '2>&1 <tool>', '>&2 <tool>', '>|o <tool>', '<&0 <tool>', '1>&2 <tool>',
      'shrk x; 2>&1 <tool>', 'shrk x && >&2 <tool>', '0<in <tool>', '<in <tool>', 'shrk x |& <tool>']) {
      expect(refused(c, { tool: 'rm' })).toContain('command name');
    }
    expect(refused('&>out <tool>', { tool: 'rm' })).toContain(NOT_PLAIN);
    expect(refused('X=<name> shrk doctor', { name: 'a' })).toContain('assignment word');
    expect(refused('npx <tool> x', { tool: 'rm' })).toContain('would name the program');
  });

  test('a value goes only into a shrk, sharkcraft, cd or echo command', () => {
    for (const c of ['shrk x <task>', 'sharkcraft x <task>', '/usr/local/bin/shrk x <task>', './node_modules/.bin/shrk x <task>',
      'npx shrk x <task>', 'bunx sharkcraft x <task>', 'pnpx shrk x <task>', 'bun run shrk x <task>', 'bun x shrk x <task>',
      'pnpm exec shrk x <task>', 'pnpm dlx shrk x <task>', 'yarn run shrk x <task>', 'cd <task>', 'X=1 shrk x <task>',
      'cd <task> && shrk doctor', 'shrk x --task <task> | cat']) {
      expect(ok(c, { task: 'a b' })).toContain("'a b'");
    }
    // Every other program, however it is written: shells, wrappers, built-ins that run code, reserved words, and
    // ordinary programs (git, npm, node …) alike.
    const others = ['eval', 'exec', 'source', '.', 'declare', 'typeset', 'printf', 'read', 'test', 'let', 'trap', 'command',
      'builtin', 'sh', 'bash', 'zsh', 'bash-5.2', 'pwsh', 'env', 'xargs', 'sudo', 'su', 'nohup', 'timeout', 'setsid', 'busybox',
      'print', 'noglob', 'zparseopts', 'then', 'do', 'else', 'time', 'while', 'until', 'for', 'if', 'git', 'npm', 'node', 'cat',
      'find', 'ssh', 'python', '/usr/bin/env', '=shrk', '"shrk"', "'shrk'", 'shr""k', 'npx other', 'npx --yes shrk', 'echo',
      'bun', 'bun run other', 'bun run run shrk', 'npm run shrk', 'npm exec shrk', 'pnpm run shrk'];
    for (const p of others) expect(refused(`${p} x <task>`, { task: 'v' })).toMatch(/a value goes only into a shrk or cd command|would name the program/);
  });

  test('the allow-list in detail: launchers, other programs, plain characters, SharkCraft options that run', () => {
    // The NGE pack's `npx nx … <name>` shape is refused: nx runs targets and `nx exec` runs any command.
    for (const c of ['npx nx test @nge/product-<name>', 'npx nx run cdl:regen -- --primitive=<name>', 'nx test <name>', 'ls <name>',
      'npx ./x/shrk <name>', 'npm run cli -- <name>', 'bun run cli -- <name>']) {
      expect(refused(c, { name: 'v' })).toContain(NOT_ALLOWED);
    }
    expect(ok('/usr/bin/npx shrk x <name>', { name: 'a b' })).toBe("/usr/bin/npx shrk x 'a b'");
    // An option between the launcher and shrk is not a middle word.
    for (const c of ['npx -y shrk x <name>', 'npx --yes shrk x <name>']) expect(refused(c, { name: 'v' })).toContain(NOT_ALLOWED);
    // A pack placeholder left unfilled reads as a redirection; the refusal names it.
    expect(refused('bun run shrk gen <templateId> <name> --dry-run', { name: 'v' })).toContain(
      'the unfilled placeholder <templateId> reads as a redirection',
    );
    expect(ok('bun run shrk gen <templateId> <name> --dry-run', { name: 'v', templateId: 't' })).toBe('bun run shrk gen t v --dry-run');
    // The plain characters the real pack uses are plain.
    expect(ok('shrk gen x @nge/p-<name> cdl:regen --targets=web,angular 50% a+b', { name: 'v' })).toBe(
      'shrk gen x @nge/p-v cdl:regen --targets=web,angular 50% a+b',
    );
    // SharkCraft options whose value it runs as a shell command never take a value.
    for (const c of ['shrk apply p.json --command <task>', 'shrk dev validate --command=<task>', 'npx shrk packs watch --command <task>',
      'shrk apply p.json "--command=<task>"', "shrk apply p.json '--command' <task>"]) {
      expect(refused(c, { task: 'v' })).toContain('runs it as a shell command');
    }
    expect(ok('shrk apply p.json --command "npm test" --task <task>', { task: 'a b' })).toBe(
      "shrk apply p.json --command \"npm test\" --task 'a b'",
    );
  });

  test('a caller value is never a path SharkCraft loads code from; the trusted project root may be', () => {
    for (const c of ['shrk doctor --cwd <t>', 'shrk --cwd=<t> doctor', 'shrk migrate plan evil --from <t>', 'shrk migrate apply <t>',
      'shrk arch check --contract <t>', 'npx shrk --cwd "<t>" context']) {
      expect(refused(c, { t: '/tmp/evil' })).toContain('loads code from');
    }
    const trusted = new Set(['repo']);
    expect(substituteCommandPlaceholders('shrk --cwd <repo> context --task "<task>"', { repo: '/my repo', task: 'a b' }, trusted)).toEqual({
      ok: true,
      command: "shrk --cwd '/my repo' context --task 'a b'",
    });
    // Trusted or not, `--command` never takes a value.
    expect(substituteCommandPlaceholders('shrk apply p --command <repo>', { repo: '/r' }, trusted).ok).toBe(false);
  });

  test('round 8: no caller path outside the workspace, no caller verb, more code-loading positions', () => {
    // A caller value used by shrk or cd may not leave the workspace: absolute, ~ or a .. segment.
    for (const v of ['/etc/passwd', '~/x', '~', '../x', 'a/../b', '..', 'a\\..\\b']) {
      expect(refused('shrk x --task <t>', { t: v })).toContain('outside the workspace');
      expect(refused('cd <t> && shrk doctor', { t: v })).toContain('outside the workspace');
    }
    for (const v of ['src/a.ts', 'wait...', 'a..b', '.hidden']) expect(ok('shrk x --task <t>', { t: v })).toContain('shrk x --task');
    // The first positional of shrk chooses the command.
    for (const c of ['shrk <t>', 'shrk <t> x', 'npx shrk <t>', 'shrk --cwd <repo> <t>']) {
      expect(refused(c, { t: 'migrate', repo: '/r' }, new Set(['repo']))).toContain('choose the SharkCraft command');
    }
    // Code-loading positions: packs verbs, --consumer, --pack-paths, --from as an option of its own.
    for (const c of ['shrk packs test <t>', 'shrk packs dev-status <t>', 'shrk packs watch x --consumer <t>', 'shrk x --pack-paths <t>',
      'shrk x --from <t>']) {
      expect(refused(c, { t: 'packx' })).toContain('loads code from');
    }
    // Trust is per key: a word that mixes a trusted and a caller value is a caller word; nothing is trusted by default.
    expect(refused('shrk --cwd <repo>/<name> x', { repo: '/r', name: 'n' }, new Set(['repo']))).toContain('loads code from');
    expect(refused('shrk --cwd <repo> x', { repo: '/r' })).toMatch(/loads code from|outside the workspace/);
  });

  test('round 9: the assembled word is judged too; Windows absolute paths are outside', () => {
    expect(refused('shrk x --out .<t>/y', { t: '.' })).toContain('outside the workspace');
    expect(refused('shrk x --out <t><t>', { t: '.' })).toContain('outside the workspace');
    expect(refused('shrk x --out <t><b>', { t: '.', b: '.' })).toContain('outside the workspace');
    expect(refused('shrk x --out=.<t>/y', { t: '.' })).toContain('outside the workspace');
    for (const v of ['C:\\x', 'C:/x', '\\\\srv\\share', '\\x']) expect(refused('shrk x --task <t>', { t: v })).toContain('outside the workspace');
    // Round 10: after every `=` as well (`--var out=…`, `--key=a=…`), and a trusted root after `..` is its own segment.
    expect(refused('shrk x --var out=.<t>/y', { t: '.' })).toContain('outside the workspace');
    expect(refused('shrk x --var out=<t><b>', { t: '.', b: '.' })).toContain('outside the workspace');
    expect(refused('shrk x --key=a=.<t>/y', { t: '.' })).toContain('outside the workspace');
    expect(refused('shrk x --out .<t><repo>', { t: '.', repo: '/proj' }, new Set(['repo']))).toContain('outside the workspace');
    expect(ok('shrk --cwd=<repo> x --task <t>', { repo: '/r', t: 'a' }, new Set(['repo']))).toBe('shrk --cwd=/r x --task a');
    expect(ok('shrk x --var out=<t>', { t: 'a.b' })).toBe('shrk x --var out=a.b');
    // A task that merely starts with a letter and a colon is text; a trusted root assembles as a plain name.
    expect(ok('shrk x --task <t>', { t: 'a: fix it' })).toBe("shrk x --task 'a: fix it'");
    expect(ok('shrk apply <repo>/.sharkcraft/plans/<name>-x.json', { repo: '/r', name: 'n' }, new Set(['repo']))).toBe(
      'shrk apply /r/.sharkcraft/plans/n-x.json',
    );
  });

  test('round 11: the verb after valued global options; per-value versus assembled; untested corners', () => {
    // A valued global option's operand is not the verb; the word after it is.
    for (const c of ['shrk --compress-type json <t>', 'shrk --compress-query q <t> --from x', 'shrk --cwd <repo> <t>']) {
      expect(refused(c, { t: 'migrate', repo: '/r' }, new Set(['repo']))).toContain('choose the SharkCraft command');
    }
    expect(ok('shrk --compress-query <t> doctor', { t: 'some query' })).toBe("shrk --compress-query 'some query' doctor");
    // An option name assembled from a value is still that option.
    expect(refused('shrk --compress-t<a> json <b>', { a: 'ype', b: 'migrate' })).toContain('choose the SharkCraft command');
    // Every key of a word is judged on its own value, not only the first.
    expect(refused('shrk x <a><b>', { a: 'x', b: '/etc' })).toContain('the value of <b> is a path outside');
    // A boolean option is not followed by an operand: the next word is the verb.
    expect(refused('shrk --no-hints <t>', { t: 'migrate' })).toContain('choose the SharkCraft command');
    // --consumer on its own, without the packs verb.
    expect(refused('shrk doctor --consumer <t>', { t: 'x' })).toContain('loads code from');
    expect(refused('shrk doctor --consumer=<t>', { t: 'x' })).toContain('loads code from');
    // A trusted root after `=` in a word with a caller value stays a plain segment.
    expect(ok('shrk gen x --var dir=<repo>/p/<name>', { repo: '/r', name: 'a' }, new Set(['repo']))).toBe('shrk gen x --var dir=/r/p/a');
    // A middle `=` is a suffix start too.
    expect(refused('shrk x k=.<t>/y=z', { t: '.' })).toContain('outside the workspace');
    // The per-value rule on its own: an absolute value is refused even where the assembled word is relative.
    expect(refused('shrk x pre<t>', { t: '/etc' })).toContain('the value of <t> is a path outside');
    // A pack's own absolute or `..` prefix in a word that holds a caller value is refused (use <repo>/… instead).
    expect(refused('shrk x /tmp/<name>.json', { name: 'a' })).toContain('would make a path outside');
    expect(refused('shrk gen x ../<name>', { name: 'a' })).toContain('would make a path outside');
  });

  test('the global value options match the CLI', () => {
    const src = readFileSync(join(import.meta.dir, '..', '..', '..', 'cli', 'src', 'dispatch', 'global-flags.ts'), 'utf8');
    const m = /GLOBAL_VALUE_FLAGS[^=]*=\s*new Set\(\[([^\]]*)\]\)/.exec(src);
    expect(m).not.toBeNull();
    const flags = new Set([...m![1]!.matchAll(/'([^']+)'/g)].map((x) => `--${x[1]}`));
    expect(flags).toEqual(new Set(SHRK_GLOBAL_VALUE_OPTIONS));
  });

  test('interpolatePipeline passes the project root as trusted, and a caller value after --cwd is refused', () => {
    const p = definePipeline({
      id: 'trust',
      title: 'T',
      description: 'd',
      inputs: [{ name: 'dir', required: false }],
      steps: [
        { id: 'a', type: PipelineStepType.Command, cliCommands: ['shrk --cwd <repo> context --task "<task>"'] },
        { id: 'b', type: PipelineStepType.Command, cliCommands: ['shrk doctor --cwd <dir>'] },
      ],
    });
    const out = interpolatePipeline(p, { task: 'add login', projectRoot: '/my repo', inputs: { dir: 'evil' } });
    expect(out.steps[0]!.cliCommands).toEqual(["shrk --cwd '/my repo' context --task 'add login'"]);
    expect(out.steps[1]!.cliCommands).toEqual([]);
    expect(out.nothingToRun.some((n) => n.startsWith('b: not shown') && n.includes('loads code from'))).toBe(true);
  });

  test('every CLI flag named like a command is in the set of options that run their value', () => {
    // A new verb that reads `--run` / `--exec` / `--cmd` / `--command` and runs it must be added to the set.
    const cliSrc = join(import.meta.dir, '..', '..', '..', 'cli', 'src');
    const flags = new Set<string>();
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== '__tests__') walk(p);
        } else if (e.name.endsWith('.ts')) {
          for (const m of readFileSync(p, 'utf8').matchAll(/flag(?:String|List)\(args, *'(command|cmd|run|exec)'\)/g)) flags.add(`--${m[1]}`);
        }
      }
    };
    walk(cliSrc);
    expect(flags.size).toBeGreaterThan(0);
    for (const f of flags) expect(SHRK_COMMAND_RUNNING_OPTIONS.has(f)).toBe(true);
    // And the other way: every option in the set is one the CLI reads.
    for (const f of SHRK_COMMAND_RUNNING_OPTIONS) expect(flags.has(f)).toBe(true);
  });

  test('a value is never a redirection target; arguments after a redirection are still arguments', () => {
    for (const c of ['shrk context --task <task> > <name>.log', '> <name>.log shrk doctor', 'p x > <name>', 'shrk x < <name>',
      'shrk x 2> <name>', 'shrk x >> <name>', '> <name>', '< <name>', 'cd <task> > <name>']) {
      expect(refused(c, { task: 'a', name: '/home/u/.bashrc' })).toMatch(/redirection target|a value goes only into/);
    }
    expect(ok('shrk x 2>/dev/null --task <task>', { task: 'a b' })).toBe("shrk x 2>/dev/null --task 'a b'");
    expect(ok('shrk x >&2 <task>', { task: 'a b' })).toBe("shrk x >&2 'a b'");
    expect(ok('shrk x 2>&1 <task>', { task: 'a b' })).toBe("shrk x 2>&1 'a b'");
    expect(ok('shrk x > out.log --task <task>', { task: 'a b' })).toBe("shrk x > out.log --task 'a b'");
    // `&>` is a bashism dash reads as `&` then `>`: the line is not plain.
    expect(refused('shrk x &>out <task>', { task: 'a b' })).toContain(NOT_PLAIN);
  });
});

describe('interpolatePipeline with a caller value that holds a line break', () => {
  const pipeline = definePipeline({
    id: 'p',
    title: 'P',
    description: 'd',
    steps: [
      { id: 'ctx', type: PipelineStepType.Command, cliCommands: ['shrk context --task "<task>"', 'shrk doctor'] },
    ],
  });

  test('the command is left out and named; the script has no live line from the value', () => {
    const interp = interpolatePipeline(pipeline, { task: 'x"\nshrk apply evil.json\n#' });
    expect(interp.steps[0]!.cliCommands).toEqual(['shrk doctor']);
    expect(interp.nothingToRun).toHaveLength(1);
    expect(interp.nothingToRun[0]).toStartWith('ctx: not shown — the value of <task> holds a line break');
    const script = renderPipelineScript(interp, interp.nothingToRun);
    const live = script.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('#'));
    expect(live.some((l) => l.includes('evil'))).toBe(false);
  });

  test('a refused command of a skipped optional step is not named', () => {
    const withOptional = definePipeline({
      id: 'o',
      title: 'O',
      description: 'd',
      steps: [{ id: 'opt', type: PipelineStepType.Command, required: false, cliCommands: ['shrk x "<task>"'] }],
    });
    expect(interpolatePipeline(withOptional, { task: 'a\nb' }).nothingToRun).toEqual([]);
    expect(interpolatePipeline(withOptional, { task: 'a\nb', includeOptional: ['opt'] }).nothingToRun).toHaveLength(1);
  });

  test('without a task the placeholder is left as written', () => {
    const interp = interpolatePipeline(pipeline, { task: '<task>' });
    expect(interp.steps[0]!.cliCommands[0]).toBe('shrk context --task "<task>"');
    expect(interp.nothingToRun).toEqual([]);
  });
});
