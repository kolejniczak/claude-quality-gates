import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { isObject, parseJson } from '../runner/json.mjs';
import { tsCrapCheck } from '../runner/checks/ts-crap-check.mjs';
import { runGates } from '../runner/run.mjs';
import { gateRepo, TS_AT_ROOT, tsPackage } from './support/gate-repo.mjs';
import { anyOf, arrayContaining, containing, matching } from './support/match.mjs';
import { outcome, wholeOutcome } from './support/outcome.mjs';

const LOCKED = { typescript: '5.6.3', eslint: '9.17.0', vitest: '2.1.8', '@vitest/coverage-istanbul': '2.1.8' };
const TS = { stacks: { typescript: { paths: ['web'] } } };

/**
 * A repo with a TypeScript package `web` and a feature branch that changes web/src/app.ts.
 * @param {Record<string, string>} tools
 * @param {{ config?: Record<string, unknown>, locked?: Record<string, string>, installed?: Record<string, string>, before?: (repo: import('./support/gate-repo.mjs').GateRepo) => void }} [o]
 */
function tsRepo(tools, o = {}) {
  const repo = gateRepo({ tools, config: { ...TS, ...o.config } });
  tsPackage(repo, 'web', o.locked ?? LOCKED, o.installed);
  o.before?.(repo);
  repo.commitAll('web package');
  repo.git('checkout', '-q', '-b', 'feature');
  repo.write('web/src/app.ts', 'export const one: number = 1;\nexport const two = 2;\n');
  repo.commitAll('change app');
  return repo;
}

const only = (/** @type {string} */ checks) => ['--mode', 'manual', '--only', checks];

/** A fake tool that prints `version` for --version and otherwise runs `body`. */
const fake = (/** @type {string} */ version, /** @type {string} */ body) =>
  `if (args.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }\n${body}`;

/** A fake tsc: --showConfig prints the resolved config with `strict`; other runs execute `body`. */
const tscFake = (/** @type {string} */ body, strict = true) =>
  fake(
    'Version 5.6.3',
    `if (args.includes('--showConfig')) { console.log(JSON.stringify({ compilerOptions: { strict: ${strict} } })); process.exit(0); }\n${body}`,
  );

describe('tsc', () => {
  test('a type error FAILs with its file and line; tsc runs --noEmit on the package tsconfig', async () => {
    const repo = tsRepo({
      tsc: tscFake(`console.log("src/app.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'."); process.exit(2);`),
    });
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({
      status: 'FAIL',
      toolVersion: 'typescript 5.6.3',
      findings: [{ file: 'web/src/app.ts', line: 1, message: containing('TS2322') }],
    });
    expect(repo.calls('tsc').at(-1)).toEqual(['--noEmit', '--pretty', 'false', '-p', 'tsconfig.json']);
  });

  test('a solution tsconfig (no files, only references) is checked through each referenced project', async () => {
    const repo = tsRepo({ tsc: tscFake('process.exit(0);') }, {
      before: (r) =>
        r.write('web/tsconfig.json', '{\n  // solution file\n  "files": [],\n  "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.node.json" },],\n}\n'),
    });
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({ status: 'PASS' });
    expect(repo.calls('tsc').filter((c) => c.includes('--noEmit')).map((c) => c.at(-1))).toEqual(['tsconfig.app.json', 'tsconfig.node.json']);
  });

  test('a project without strict: true FAILs, as the recipe requires strict', async () => {
    const repo = tsRepo({ tsc: tscFake('process.exit(0);', false) });
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({ status: 'FAIL', findings: [{ file: 'web/tsconfig.json', message: 'strict is not enabled (the recipe requires strict: true)' }] });
    expect(repo.calls('tsc')).toContainEqual(['--showConfig', '-p', 'tsconfig.json']);
  });

  /**
   * Replaces web/tsconfig.json with `text`; null removes it, undefined leaves the default.
   * @param {import('./support/gate-repo.mjs').GateRepo} repo @param {string | null | undefined} text
   */
  function writeTsconfig(repo, text) {
    if (text === null) rmSync(join(repo.root, 'web/tsconfig.json'));
    else if (text !== undefined) repo.write('web/tsconfig.json', text);
  }

  test.each([
    ['a tsconfig.json with files of its own is the only project, whatever it references', '{ "include": ["src"], "references": [{ "path": "./app" }] }', [], ['tsconfig.json']],
    [
      'a reference to a directory gets /tsconfig.json appended; a reference to a file is kept',
      '{ "files": [], "references": [{ "path": "./app" }, { "path": "lib/" }, { "path": "./tsconfig.node.json" }] }',
      ['app/tsconfig.json', 'lib/tsconfig.json'],
      ['app/tsconfig.json', 'lib/tsconfig.json', 'tsconfig.node.json'],
    ],
  ])('%s', async (_name, tsconfig, projectFiles, projects) => {
    const repo = tsRepo({ tsc: tscFake('process.exit(0);') }, {
      before: (r) => {
        writeTsconfig(r, tsconfig);
        for (const file of projectFiles) r.write(`web/${file}`, '{}\n');
      },
    });
    expect(outcome((await repo.gate(only('tsc'))).result('tsc'))).toEqual(
      wholeOutcome({ status: 'PASS', toolVersion: 'typescript 5.6.3', details: { package: 'web', projects } }),
    );
  });

  const TYPE_ERROR = 'src/app.ts(1,14): error TS2322: Bad.';
  const NO_PATH = '{ "files": [], "references": [{ "prepend": true }] }\n';
  test.each([
    ['a solution tsconfig with a reference that has no path', tscFake('process.exit(0);'), NO_PATH, 'web: tsconfig.json has a reference without a path: {"prepend":true}'],
    // null: the package has no tsconfig.json.
    ['a package without a tsconfig.json', tscFake('process.exit(0);'), null, 'web: no tsconfig.json; set checks.tsc.projects'],
    ['a tsconfig.json that is not an object', tscFake('process.exit(0);'), '[]', 'web: tsconfig.json is not a JSON object'],
    ['a solution tsconfig whose references are not a list', tscFake('process.exit(0);'), '{ "files": [], "references": {} }', 'web: tsconfig.json references is not a list'],
    [
      'an option or project error (TS5xxx): tsc checked no code',
      tscFake(`console.log("error TS5058: The specified path does not exist: 'tsconfig.json'."); process.exit(1);`),
      undefined,
      "web/tsconfig.json: TS5058: The specified path does not exist: 'tsconfig.json'.",
    ],
    [
      '--showConfig output that is not JSON, with its exit code and output',
      fake('Version 5.6.3', `console.log('not json'); console.error('bad config'); process.exit(1);`),
      undefined,
      'web/tsconfig.json: tsc --showConfig exited 1: not json\nbad config',
    ],
    [
      // The tool step's tail: stdout, then stderr, each on its own lines (they were run together).
      '--showConfig output that is not JSON, its stdout not ending in a newline',
      fake('Version 5.6.3', `process.stdout.write('not json'); console.error('bad config'); process.exit(1);`),
      undefined,
      'web/tsconfig.json: tsc --showConfig exited 1: not json\nbad config',
    ],
    [
      'diagnostics with exit 0 (the exit code and the diagnostics disagree)',
      tscFake(`console.log(${JSON.stringify(TYPE_ERROR)}); process.exit(0);`),
      undefined,
      `web/tsconfig.json: tsc exited 0 with 1 diagnostic(s): ${TYPE_ERROR}`,
    ],
    [
      'a failing exit with no diagnostics (the exit code and the diagnostics disagree)',
      tscFake(`console.log('crashed'); process.exit(2);`),
      undefined,
      'web/tsconfig.json: tsc exited 2 with 0 diagnostic(s): crashed',
    ],
    [
      // The tool step's tail, as above.
      'a failing exit with no diagnostics, its stdout not ending in a newline',
      tscFake(`process.stdout.write('crashed'); process.stderr.write('out of memory'); process.exit(2);`),
      undefined,
      'web/tsconfig.json: tsc exited 2 with 0 diagnostic(s): crashed\nout of memory',
    ],
  ])('%s is ERROR', async (_name, tsc, tsconfig, error) => {
    const repo = tsRepo({ tsc }, { before: (r) => writeTsconfig(r, tsconfig) });
    const { result } = await repo.gate(only('tsc'));
    expect(outcome(result('tsc'))).toEqual(wholeOutcome({ status: 'ERROR', toolVersion: 'typescript 5.6.3', error }));
  });

  test('a diagnostic with no file (not TS5xxx/TS6xxx) is a finding without a file', async () => {
    const repo = tsRepo({ tsc: tscFake(`console.log("error TS2688: Cannot find type definition file for 'node'."); process.exit(2);`) });
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({ status: 'FAIL', details: { package: 'web', projects: ['tsconfig.json'] } });
    expect(result('tsc').findings).toEqual([{ message: "TS2688: Cannot find type definition file for 'node'." }]);
  });

  test('a tool the lock file does not list is ERROR naming the install command, even with nothing changed', async () => {
    const repo = tsRepo({}, { locked: { vitest: '2.1.8' } });
    repo.git('checkout', '-q', 'main');
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({ status: 'ERROR', error: matching(/typescript is not installed.*npm install --save-dev typescript/) });
  });

  test('a tool installed at a version other than the locked one is ERROR', async () => {
    const repo = tsRepo({}, { installed: { ...LOCKED, typescript: '5.5.0' } });
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({ status: 'ERROR', error: matching(/typescript 5\.5\.0 is installed in web, but the lock file pins 5\.6\.3\. Run: npm ci/) });
  });

  test('a node_modules that does not match the lock file is ERROR saying npm ci, not a list of type errors', async () => {
    const repo = tsRepo({ tsc: tscFake('process.exit(0);') }, { locked: { ...LOCKED, 'react-router': '7.18.4' }, installed: LOCKED });
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({
      status: 'ERROR',
      error: matching(/node_modules in web does not match package-lock\.json: react-router 7\.18\.4 missing\. Run: npm ci/),
    });
  });

  test('runs when a commit only deletes a file in the package', async () => {
    const repo = tsRepo({ tsc: tscFake('process.exit(0);') });
    repo.git('rm', '-q', 'web/src/app.ts');
    repo.commitAll('delete app.ts');
    const { result } = await repo.gate(['--mode', 'manual', '--base', 'HEAD~1', '--only', 'tsc']);
    expect(result('tsc')).toMatchObject({ status: 'PASS' });
  });

  test('is SKIP, with its reason, when nothing under the package changed', async () => {
    const repo = tsRepo({ tsc: tscFake('process.exit(0);') });
    repo.write('docs/readme.md', 'changed\n');
    repo.commitAll('docs only');
    const { result } = await repo.gate(['--mode', 'manual', '--base', 'HEAD~1', '--only', 'tsc']);
    expect(result('tsc')).toMatchObject({ status: 'SKIP', skipReason: 'no change under web in scope', toolVersion: 'typescript 5.6.3' });
  });
});

/** @param {object[]} report @param {number} code */
const RECIPE_RULES = { '@typescript-eslint/no-floating-promises': ['error'], 'react-hooks/rules-of-hooks': ['error'] };
/**
 * @param {unknown} report @param {number} code @param {Record<string, unknown>} [rules] what --print-config shows
 * @param {string} [say] code the lint run runs before it exits, such as printing to its streams
 */
const eslintTool = (report, code, rules = RECIPE_RULES, say = '') =>
  fake(
    'v9.17.0',
    `if (args.includes('--print-config') && !arg('--print-config').startsWith('./')) { console.error("Value for 'print-config' of type 'path::String' required."); process.exit(2); }
if (args.includes('--print-config')) { console.log(JSON.stringify({ rules: ${JSON.stringify(rules)} })); process.exit(0); }
${say}
fs.writeFileSync(arg('--output-file'), ${JSON.stringify(JSON.stringify(report))}.replaceAll('{PKG}', process.cwd().replaceAll(path.sep, '/'))); process.exit(${code});`,
  );

/** @typedef {{ ruleId: string | null, severity: number, line: number, message?: string }} LintMessage */
const lintResult = (/** @type {LintMessage[]} */ messages) => ({
  filePath: '{PKG}/src/app.ts',
  messages,
  errorCount: messages.filter((m) => m.severity === 2).length,
  warningCount: messages.filter((m) => m.severity === 1).length,
});

describe('eslint', () => {
  test('an error or a warning FAILs, each with its rule, file and line', async () => {
    const report = [
      lintResult([
        { ruleId: '@typescript-eslint/no-floating-promises', severity: 2, line: 3, message: 'Promises must be awaited' },
        { ruleId: 'react-hooks/exhaustive-deps', severity: 1, line: 7, message: 'missing dependency' },
      ]),
    ];
    const repo = tsRepo({ eslint: eslintTool(report, 1) });
    const { result } = await repo.gate(only('eslint'));
    expect(result('eslint')).toMatchObject({
      status: 'FAIL',
      toolVersion: 'eslint 9.17.0',
      findings: [
        { file: 'web/src/app.ts', line: 3, message: matching(/^error @typescript-eslint\/no-floating-promises: Promises/) },
        { file: 'web/src/app.ts', line: 7, message: matching(/^warning react-hooks\/exhaustive-deps/) },
      ],
    });
    expect(repo.calls('eslint').at(-1)).toEqual(arrayContaining(['.', '--format', 'json', '--output-file']));
  });

  test('a config without recommendedTypeChecked FAILs, and so does a React package without react-hooks', async () => {
    const plain = tsRepo({ eslint: eslintTool([lintResult([])], 0, { 'no-unused-vars': 'error', '@typescript-eslint/no-floating-promises': 'off' }) });
    expect((await plain.gate(only('eslint'))).result('eslint')).toMatchObject({
      status: 'FAIL',
      findings: [{ file: 'web/package.json', message: matching(/recommendedTypeChecked.*no-floating-promises is off/) }],
    });
    expect(plain.calls('eslint')).toContainEqual(['--print-config', './src/app.ts']);

    const react = tsRepo({ eslint: eslintTool([lintResult([])], 0, { '@typescript-eslint/no-floating-promises': [2] }) }, { locked: { ...LOCKED, react: '18.3.1' } });
    expect((await react.gate(only('eslint'))).result('eslint')).toMatchObject({
      status: 'FAIL',
      findings: [{ file: 'web/package.json', message: matching(/react-hooks recommended.*rules-of-hooks is off/) }],
    });
  });

  test.each([
    { from: 'a tracked source file when only a test changed', changed: 'src/app.test.ts', sample: './src/app.ts' },
    { from: 'a changed source file named -… as ./-…', changed: '-app.ts', sample: './-app.ts' },
  ])('in a package at the repo root, reads the config from $from', async ({ changed, sample }) => {
    const repo = gateRepo({ tools: { eslint: eslintTool([lintResult([])], 0) }, config: TS_AT_ROOT });
    tsPackage(repo, '.', LOCKED);
    repo.commitAll('root package');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write(changed, 'export const checked = true;\n');
    repo.commitAll(`change ${changed}`);
    expect((await repo.gate(only('eslint'))).result('eslint')).toMatchObject({ status: 'PASS', details: { package: '.' } });
    expect(repo.calls('eslint')).toContainEqual(['--print-config', sample]);
  });

  test('passes when every linted file is clean', async () => {
    const repo = tsRepo({ eslint: eslintTool([lintResult([])], 0) });
    const { result } = await repo.gate(only('eslint'));
    expect(result('eslint')).toMatchObject({ status: 'PASS', details: { package: 'web', files: 1 } });
  });

  test('a package with no TypeScript source file left is ERROR: there is no file to read its config for', async () => {
    const repo = tsRepo({ eslint: eslintTool([lintResult([])], 0) });
    repo.git('rm', '-q', 'web/src/app.ts');
    repo.commitAll('delete app.ts');
    const { result } = await repo.gate(['--mode', 'manual', '--base', 'HEAD~1', '--only', 'eslint']);
    expect(outcome(result('eslint'))).toEqual(
      wholeOutcome({ status: 'ERROR', toolVersion: 'eslint 9.17.0', error: 'web: no TypeScript source file to read the ESLint config for' }),
    );
  });

  const unreadable = (/** @type {string} */ reason) => `web: eslint report cannot be read: ${reason}`;
  // reportPath: whether the ERROR names the report (it does once eslint has run on the package).
  // An ERROR that quotes eslint's output quotes stdout, then stderr (the tool step's tail rule).
  test.each([
    {
      name: 'a config that cannot be printed',
      tool: fake('v9.17.0', `console.log('Oops!'); console.error('ESLint could not find an eslint.config.(js|mjs|cjs) file.'); process.exit(2);`),
      error: 'web: eslint --print-config src/app.ts exited 2: Oops!\nESLint could not find an eslint.config.(js|mjs|cjs) file.',
      reportPath: false,
    },
    {
      name: 'a config error (exit 2)',
      tool: eslintTool([], 2, RECIPE_RULES, `console.log('Linting...'); console.error('Oops! Something went wrong!');`),
      error: 'web: eslint exited 2: Linting...\nOops! Something went wrong!',
      reportPath: true,
    },
    {
      // The tool step's "wrote no report" (ticket 09, owner decision 2), which quotes the run.
      name: 'a run that wrote no report',
      tool: eslintTool([], 0, RECIPE_RULES, `console.log('Linting...'); console.error('odd'); process.exit(0);`),
      error: 'web: eslint wrote no report (exit 0): Linting...\nodd',
      reportPath: false,
    },
    { name: 'a run that linted no files', tool: eslintTool([], 0), error: 'web: eslint linted no files', reportPath: true },
    { name: 'exit 1 with no error in the report', tool: eslintTool([lintResult([])], 1), error: 'web: eslint exited 1 but its report lists no error', reportPath: true },
    { name: 'a report that is not an array', tool: eslintTool({}, 1), error: unreadable('(root): must be array in {}'), reportPath: true },
    {
      name: 'a result without messages',
      tool: eslintTool([{ filePath: 'src/app.ts', errorCount: 0 }], 1),
      error: unreadable('/0/messages: is missing in {"filePath":"src/app.ts","errorCount":0}'),
      reportPath: true,
    },
    {
      name: 'a message without text',
      tool: eslintTool([{ filePath: 'src/app.ts', messages: [{ ruleId: 'semi', severity: 2, line: 1 }], errorCount: 1 }], 1),
      error: unreadable('/0/messages/0/message: is missing in {"ruleId":"semi","severity":2,"line":1}'),
      reportPath: true,
    },
  ])('$name is ERROR', async ({ tool, error, reportPath }) => {
    const repo = tsRepo({ eslint: tool });
    const { result, ran } = await repo.gate(only('eslint'));
    const report = String(ran().reportPath).replace(/result\.json$/, 'eslint/web.eslint.json');
    expect(outcome(result('eslint'))).toEqual(
      wholeOutcome({ status: 'ERROR', toolVersion: 'eslint 9.17.0', error, ...(reportPath ? { reportPath: report } : {}) }),
    );
  });
});

describe('prettier', () => {
  test('is SKIP, with its reason, in a package that does not use Prettier', async () => {
    const repo = tsRepo({});
    const { result } = await repo.gate(only('prettier'));
    expect(result('prettier')).toMatchObject({ status: 'SKIP', skipReason: 'web does not use Prettier (no prettier in its package.json or config)' });
  });

  test('a transitive prettier in the lock file does not mean the package uses Prettier', async () => {
    const repo = tsRepo({}, {
      before: (r) => {
        const lock = parseJson(readFileSync(join(r.root, 'web/package-lock.json'), 'utf8'));
        if (!isObject(lock) || !isObject(lock.packages)) throw new Error('the test lock file has no packages');
        lock.packages['node_modules/prettier'] = { version: '3.4.2', dev: true };
        r.write('web/package-lock.json', JSON.stringify(lock));
        r.write('web/node_modules/prettier/package.json', JSON.stringify({ name: 'prettier', version: '3.4.2' }));
      },
    });
    expect((await repo.gate(only('prettier'))).result('prettier')).toMatchObject({ status: 'SKIP' });
  });

  test('a Prettier config without Prettier in the lock file is ERROR', async () => {
    const repo = tsRepo({}, { before: (r) => r.write('web/.prettierrc', '{}\n') });
    const { result } = await repo.gate(only('prettier'));
    expect(result('prettier')).toMatchObject({ status: 'ERROR', error: matching(/prettier is not installed/) });
  });

  const WITH_PRETTIER = { ...LOCKED, prettier: '3.4.2' };

  test('FAILs listing each unformatted file', async () => {
    const unformatted = tsRepo(
      { prettier: fake('3.4.2', "console.log('Checking formatting...'); console.warn('[warn] src/app.ts'); console.warn('[warn] Code style issues found in the above file. Run Prettier with --write to fix.'); process.exit(1);") },
      { locked: WITH_PRETTIER },
    );
    const { result } = await unformatted.gate(only('prettier'));
    expect(outcome(result('prettier'))).toEqual(
      wholeOutcome({ status: 'FAIL', toolVersion: 'prettier 3.4.2', findings: [{ file: 'web/src/app.ts', message: 'not formatted with Prettier' }], details: { package: 'web' } }),
    );
    expect(unformatted.calls('prettier').at(-1)).toEqual(['--check', '.']);
  });

  test.each([
    // The tool step's tail: stdout, then stderr, without the blank line between them.
    ['exit 2, with output on both streams', "console.log('Checking formatting...'); console.error('[error] Invalid configuration'); process.exit(2);", 'web: prettier exited 2 listing 0 file(s): Checking formatting...\n[error] Invalid configuration'],
    ['exit 1 without a file listed', "console.log('Checking formatting...'); process.exit(1);", 'web: prettier exited 1 listing 0 file(s): Checking formatting...'],
    ['exit 0 with a file listed', "console.warn('[warn] src/app.ts'); process.exit(0);", 'web: prettier exited 0 listing 1 file(s): [warn] src/app.ts'],
  ])('%s is ERROR', async (_name, body, error) => {
    const repo = tsRepo({ prettier: fake('3.4.2', body) }, { locked: WITH_PRETTIER });
    expect(outcome((await repo.gate(only('prettier'))).result('prettier'))).toEqual(wholeOutcome({ status: 'ERROR', toolVersion: 'prettier 3.4.2', error }));
  });
});

/**
 * A fake vitest: writes the JSON reporter output and, unless `coverage` is false, an Istanbul
 * coverage-final.json.
 * @param {{ total: number, failed?: string[], code?: number, coverage?: boolean }} r
 */
const vitestTool = (r) =>
  fake(
    'vitest/2.1.8 win32-x64 node-v24.18.0',
    `const val = (k) => args.find((a) => a.startsWith(k + '='))?.slice(k.length + 1);
const failed = ${JSON.stringify(r.failed ?? [])};
fs.writeFileSync(val('--outputFile.json'), JSON.stringify({
  numTotalTests: ${r.total}, numFailedTests: failed.length, numPassedTests: ${r.total} - failed.length, success: failed.length === 0,
  testResults: [{ name: path.join(process.cwd(), 'src/app.test.ts'), status: failed.length ? 'failed' : 'passed',
    assertionResults: failed.map((t) => ({ fullName: t, status: 'failed', failureMessages: ['expected 1 to be 2'] })) }],
}));
if (${r.coverage !== false}) {
  fs.mkdirSync(val('--coverage.reportsDirectory'), { recursive: true });
  fs.writeFileSync(path.join(val('--coverage.reportsDirectory'), 'coverage-final.json'), '{}');
}
process.exit(${r.code ?? 0});`,
  );

/**
 * A fake vitest that writes `text` verbatim as its JSON results (no file when undefined), prints
 * "Running tests" to stdout and `stderr` (if given) to stderr, and exits `code`.
 * @param {string | undefined} text @param {number} code @param {string} [stderr]
 */
const vitestWrites = (text, code, stderr) =>
  fake(
    'vitest/2.1.8 win32-x64 node-v24.18.0',
    `const text = ${JSON.stringify(text ?? null)};
if (text !== null) fs.writeFileSync(args.find((a) => a.startsWith('--outputFile.json='))?.slice('--outputFile.json='.length), text);
if (${stderr !== undefined}) { console.log('Running tests'); console.error(${JSON.stringify(stderr ?? '')}); }
process.exit(${code});`,
  );

describe('vitest', () => {
  test('passes and keeps the Istanbul coverage for TS CRAP', async () => {
    const repo = tsRepo({ vitest: vitestTool({ total: 3 }) });
    const { result } = await repo.gate(only('vitest'));
    expect(result('vitest')).toMatchObject({
      status: 'PASS',
      toolVersion: 'vitest 2.1.8, @vitest/coverage-istanbul 2.1.8',
      details: { package: 'web', tests: 3, coverageFile: matching(/^\.metrics\/quality-gates\/.+\/vitest\/web\/coverage\/coverage-final\.json$/) },
    });
    expect(repo.calls('vitest').at(-1)).toEqual(
      arrayContaining(['run', '--coverage.enabled=true', '--coverage.provider=istanbul', '--coverage.reporter=json']),
    );
  });

  test('hands its coverage to TS CRAP inside the run only: neither the result nor result.json carries it', async () => {
    const repo = tsRepo({ vitest: vitestTool({ total: 3 }) });
    const report = await runGates({ repoRoot: repo.root, mode: 'manual', only: ['vitest'] });
    const result = report.results.find((r) => r.check === 'vitest');
    expect(result).toMatchObject({ status: 'PASS' });
    expect(result).not.toHaveProperty('coverage');
    const written = parseJson(readFileSync(join(repo.root, /** @type {string} */ (report.reportPath)), 'utf8'));
    expect(written).toMatchObject({ results: [{ check: 'vitest', status: 'PASS' }] });
    expect(isObject(written) && Array.isArray(written.results) ? written.results[0] : null).not.toHaveProperty('coverage');
  });

  test('a failing test FAILs naming it', async () => {
    const repo = tsRepo({ vitest: vitestTool({ total: 3, failed: ['app > adds'], code: 1 }) });
    const { result } = await repo.gate(only('vitest'));
    expect(result('vitest')).toMatchObject({ status: 'FAIL', findings: [{ file: 'web/src/app.test.ts', message: 'app > adds: expected 1 to be 2' }] });
  });

  test('a run with no tests is ERROR, not PASS', async () => {
    const repo = tsRepo({ vitest: vitestTool({ total: 0, code: 0 }) });
    const { result } = await repo.gate(only('vitest'));
    expect(result('vitest')).toMatchObject({ status: 'ERROR', error: matching(/ran no tests/) });
  });

  test('without @vitest/coverage-istanbul in the lock file it is ERROR naming the install', async () => {
    const noCoverage = Object.fromEntries(Object.entries(LOCKED).filter(([name]) => name !== '@vitest/coverage-istanbul'));
    const repo = tsRepo({ vitest: vitestTool({ total: 3 }) }, { locked: noCoverage });
    const { result } = await repo.gate(only('vitest'));
    expect(result('vitest')).toMatchObject({ status: 'ERROR', error: matching(/@vitest\/coverage-istanbul is not installed.*npm install --save-dev @vitest\/coverage-istanbul/) });
  });

  test('a coverage provider at another version than vitest is ERROR', async () => {
    const repo = tsRepo({ vitest: vitestTool({ total: 3 }) }, { locked: { ...LOCKED, '@vitest/coverage-istanbul': '2.1.4' } });
    const { result } = await repo.gate(only('vitest'));
    expect(result('vitest')).toMatchObject({ status: 'ERROR', error: matching(/coverage-istanbul 2\.1\.4 does not match vitest 2\.1\.8/) });
  });

  test('a passing run that wrote no coverage is ERROR', async () => {
    const repo = tsRepo({ vitest: vitestTool({ total: 3, coverage: false }) });
    const { result } = await repo.gate(only('vitest'));
    expect(result('vitest')).toMatchObject({ status: 'ERROR', error: matching(/no Istanbul coverage/) });
  });

  // The tool step's texts: an unreadable report, and an ERROR or finding that quotes stdout, then stderr.
  const unreadable = (/** @type {string} */ reason) => ({ status: 'ERROR', error: `web: vitest report cannot be read: ${reason}` });
  const json = (/** @type {unknown} */ v) => JSON.stringify(v);
  test.each([
    { name: 'results that are not an object', text: json([]), code: 1, expected: unreadable('(root): must be object in []') },
    { name: 'results that are null', text: json(null), code: 1, expected: unreadable('(root): must be object in null') },
    { name: 'results without numTotalTests', text: json({ numFailedTests: 0 }), code: 0, expected: unreadable('/numTotalTests: is missing in {"numFailedTests":0}') },
    { name: 'results without numFailedTests', text: json({ numTotalTests: 3 }), code: 1, expected: unreadable('/numFailedTests: is missing in {"numTotalTests":3}') },
    { name: 'a fractional numFailedTests', text: json({ numTotalTests: 3, numFailedTests: 1.5 }), code: 1, expected: unreadable('/numFailedTests: must be integer in 1.5') },
    { name: 'a numTotalTests given as a string', text: json({ numTotalTests: '3', numFailedTests: 0 }), code: 0, expected: unreadable('/numTotalTests: must be integer in "3"') },
    {
      // ERROR, not a finding about "undefined".
      name: 'a failed test in a file without a name',
      text: json({ numTotalTests: 1, numFailedTests: 1, testResults: [{ assertionResults: [{ fullName: 'adds', status: 'failed' }] }] }),
      code: 1,
      expected: unreadable('/testResults/0/name: is missing in {"assertionResults":[{"fullName":"adds","status":"failed"}]}'),
    },
    {
      name: 'results that are not JSON',
      text: 'not json',
      code: 1,
      // The regex covers only V8's JSON.parse message, whose wording can change with Node.
      expected: { status: 'ERROR', error: matching(/^web: vitest report cannot be read: [^\n]+$/) },
    },
    { name: 'no results file', text: undefined, code: 1, expected: { status: 'ERROR', error: 'web: vitest wrote no report (exit 1): ', reportPath: null } },
    {
      name: 'no results file, with output on both streams',
      text: undefined,
      code: 1,
      stderr: 'Startup Error',
      expected: { status: 'ERROR', error: 'web: vitest wrote no report (exit 1): Running tests\nStartup Error', reportPath: null },
    },
    {
      name: 'a run with no tests',
      text: json({ numTotalTests: 0, numFailedTests: 0 }),
      code: 0,
      expected: { status: 'ERROR', error: 'web: vitest ran no tests (exit 0); is test discovery broken?' },
    },
    {
      name: 'a passing run that wrote no coverage',
      text: json({ numTotalTests: 2, numFailedTests: 0 }),
      code: 0,
      expected: { status: 'ERROR', error: matching(/^web: vitest passed but wrote no Istanbul coverage \(\.metrics\/quality-gates\/[^)]+\/vitest\/web\/coverage\/coverage-final\.json\)$/) },
    },
    {
      name: 'a non-zero exit with every test passing, with output on both streams',
      text: json({ numTotalTests: 2, numFailedTests: 0, testResults: [] }),
      code: 1,
      stderr: 'ERROR: Coverage for lines (50%) does not meet global threshold (80%)',
      expected: {
        status: 'FAIL',
        findings: [{ message: 'vitest exited 1 with 0 failed test(s): Running tests\nERROR: Coverage for lines (50%) does not meet global threshold (80%)' }],
        details: { package: 'web', tests: 2, failed: 0 },
      },
    },
    {
      name: 'failed tests without testResults',
      text: json({ numTotalTests: 2, numFailedTests: 1 }),
      code: 1,
      expected: { status: 'FAIL', findings: [{ message: 'vitest exited 1 with 1 failed test(s): ' }], details: { package: 'web', tests: 2, failed: 1 } },
    },
    {
      name: 'failed tests in a file without assertionResults',
      text: json({ numTotalTests: 2, numFailedTests: 1, testResults: [{ name: 'src/app.test.ts' }] }),
      code: 1,
      expected: { status: 'FAIL', findings: [{ message: 'vitest exited 1 with 1 failed test(s): ' }], details: { package: 'web', tests: 2, failed: 1 } },
    },
    {
      name: 'a failed assertion without failureMessages',
      text: json({ numTotalTests: 2, numFailedTests: 1, testResults: [{ name: 'src/app.test.ts', assertionResults: [{ fullName: 'adds', status: 'failed' }] }] }),
      code: 1,
      expected: { status: 'FAIL', findings: [{ file: 'src/app.test.ts', message: 'adds: ' }], details: { package: 'web', tests: 2, failed: 1 } },
    },
    {
      name: 'a non-zero exit with every test passing',
      text: json({ numTotalTests: 2, numFailedTests: 0, testResults: [] }),
      code: 1,
      expected: { status: 'FAIL', findings: [{ message: 'vitest exited 1 with 0 failed test(s): ' }], details: { package: 'web', tests: 2, failed: 0 } },
    },
  ])('$name', async ({ text, code, stderr, expected }) => {
    const repo = tsRepo({ vitest: vitestWrites(text, code, stderr) });
    const { result, ran } = await repo.gate(only('vitest'));
    const run = ran();
    expect(result('vitest')).toEqual({
      check: 'vitest',
      required: true,
      kind: 'whole-area',
      scope: run.scope,
      stateId: `commit:${repo.git('rev-parse', 'HEAD')}`,
      configHash: matching(/^[0-9a-f]{64}$/),
      durationMs: anyOf(Number),
      toolVersion: 'vitest 2.1.8, @vitest/coverage-istanbul 2.1.8',
      findings: [],
      notes: [],
      skipReason: null,
      error: null,
      reportPath: String(run.reportPath).replace(/result\.json$/, 'vitest/web/vitest.json'),
      ...expected,
    });
  });
});

describe('ts-crap', () => {
  const estreeManifest = parseJson(readFileSync(new URL('../node_modules/@typescript-eslint/typescript-estree/package.json', import.meta.url), 'utf8'));
  const estree = isObject(estreeManifest) && typeof estreeManifest.version === 'string' ? estreeManifest.version : '(unknown)';
  const PARSER_VERSION = `@typescript-eslint/typescript-estree ${estree}`;
  const fixtureSource = readFileSync(new URL('./fixtures/ts-crap/src/fixture.tsx', import.meta.url), 'utf8');
  const fixtureCoverage = readFileSync(new URL('./fixtures/ts-crap/coverage-final.esbuild.json', import.meta.url), 'utf8');

  /**
   * A passing vitest fake that writes `coverageJs` as its coverage-final.json. The expression sees
   * `cov`, the fixture's real Istanbul entry, and `file`, the package's src/fixture.tsx.
   * @param {string} coverageJs
   */
  const vitestWritingCoverage = (coverageJs) =>
    fake(
      'vitest/2.1.8',
      `const val = (k) => args.find((a) => a.startsWith(k + '='))?.slice(k.length + 1);
fs.writeFileSync(val('--outputFile.json'), JSON.stringify({ numTotalTests: 1, numFailedTests: 0, testResults: [] }));
const cov = JSON.parse(${JSON.stringify(fixtureCoverage)})['src/fixture.tsx'];
const file = path.join(process.cwd(), 'src', 'fixture.tsx');
fs.mkdirSync(val('--coverage.reportsDirectory'), { recursive: true });
fs.writeFileSync(path.join(val('--coverage.reportsDirectory'), 'coverage-final.json'), ${coverageJs});`,
    );

  /** A vitest fake whose coverage is the fixture's real Istanbul output, placed at web/src/fixture.tsx. */
  const coveringVitest = vitestWritingCoverage('JSON.stringify({ [file]: { ...cov, path: file } })');
  const oldSource = fixtureSource.replace('export function unused', 'export function unusedOld');

  /**
   * Packages (default `web`) whose fixture.tsx the feature branch changes.
   * `emptyParser` installs a typescript-estree with no parse function instead of the real one.
   * @param {{ linkParser?: boolean, emptyParser?: boolean, limit?: number, change?: (repo: import('./support/gate-repo.mjs').GateRepo) => void, vitest?: string, packages?: string[] }} [o]
   */
  function crapRepo(o = {}) {
    const packages = o.packages ?? ['web'];
    const locked = { ...LOCKED, '@typescript-eslint/typescript-estree': estree };
    const checks = o.limit === undefined ? {} : { checks: { 'ts-crap': { limit: o.limit } } };
    const repo = gateRepo({ tools: { vitest: o.vitest ?? coveringVitest }, config: { stacks: { typescript: { paths: packages } }, ...checks } });
    for (const pkg of packages) {
      tsPackage(repo, pkg, locked, LOCKED);
      const parserDir = `${pkg}/node_modules/@typescript-eslint/typescript-estree`;
      if (o.emptyParser) {
        repo.write(`${parserDir}/package.json`, JSON.stringify({ name: '@typescript-eslint/typescript-estree', version: estree, main: 'index.js' }));
        repo.write(`${parserDir}/index.js`, 'module.exports = {};\n');
      } else if (o.linkParser !== false) {
        mkdirSync(join(repo.root, `${pkg}/node_modules/@typescript-eslint`), { recursive: true });
        symlinkSync(fileURLToPath(new URL('../node_modules/@typescript-eslint/typescript-estree', import.meta.url)), join(repo.root, parserDir), 'junction');
      }
      repo.write(`${pkg}/src/fixture.tsx`, oldSource);
    }
    repo.commitAll('packages');
    repo.git('checkout', '-q', '-b', 'feature');
    (o.change ?? ((r) => { for (const pkg of packages) r.write(`${pkg}/src/fixture.tsx`, fixtureSource); }))(repo);
    repo.commitAll('change fixture');
    return repo;
  }

  test('scores the changed functions from this run\'s coverage and blocks', async () => {
    const repo = crapRepo();
    const { code, result, output } = await repo.gate(only('vitest,ts-crap'));
    expect(result('ts-crap')).toMatchObject({
      status: 'FAIL',
      required: true,
      toolVersion: `@typescript-eslint/typescript-estree ${estree}`,
      findings: [{ file: 'web/src/fixture.tsx', line: 32, message: 'unused: CRAP 12.00 >= 10 (complexity 3, coverage 0%)' }],
      details: { functionsScored: 1, synthetic: ['web/src/fixture.tsx:10 class field initializers (no constructor in the source)'] },
    });
    expect(output).toMatch(/^FAIL {2}ts-crap \[/m);
    expect(code).toBe(1);
  });

  test('scores the changed functions of every package, each from its own package\'s coverage', async () => {
    const repo = crapRepo({ packages: ['web', 'api'] });
    const { result } = await repo.gate(only('vitest,ts-crap'));
    expect(result('ts-crap')).toMatchObject({
      status: 'FAIL',
      findings: [
        { file: 'web/src/fixture.tsx', line: 32, message: 'unused: CRAP 12.00 >= 10 (complexity 3, coverage 0%)' },
        { file: 'api/src/fixture.tsx', line: 32, message: 'unused: CRAP 12.00 >= 10 (complexity 3, coverage 0%)' },
      ],
      details: { functionsScored: 2 },
    });
  });

  test.each([
    [
      'a changed source file missing from the coverage is ERROR; a changed test file is not scored',
      () =>
        crapRepo({
          change: (r) => {
            r.write('web/src/other.ts', 'export const two = () => 2;\n');
            r.write('web/src/fixture.test.ts', 'it("x", () => {});\n');
          },
        }),
      'vitest,ts-crap',
      { toolVersion: PARSER_VERSION, error: 'web/src/other.ts: no Istanbul coverage for this file; was it excluded from coverage, or not under test?' },
    ],
    [
      'a coverage file that is not an object of files is ERROR',
      () => crapRepo({ vitest: vitestWritingCoverage("'null'") }),
      'vitest,ts-crap',
      {
        toolVersion: PARSER_VERSION,
        error: matching(/^\.metrics\/quality-gates\/[\d_-]+-manual\/vitest\/web\/coverage\/coverage-final\.json is not Istanbul coverage \(no object of files\)$/),
      },
    ],
    ['without typescript-estree installed in the package it is ERROR', () => crapRepo({ linkParser: false }), 'vitest,ts-crap', { toolVersion: null, error: `@typescript-eslint/typescript-estree ${estree} is in the lock file but not installed in web. Run: npm ci` }],
    ['is ERROR when vitest did not run in this run, so there is no coverage', () => crapRepo(), 'ts-crap', { toolVersion: PARSER_VERSION, error: 'the vitest check did not run in this run, so there is no coverage' }],
  ])('%s', async (_name, makeRepo, checks, expected) => {
    const { result } = await makeRepo().gate(only(checks));
    expect(outcome(result('ts-crap'))).toEqual(wholeOutcome({ status: 'ERROR', ...expected }));
  });

  // The run folder is named by the run's start time, which the --now option does not set.
  const REPORT = matching(/^\.metrics\/quality-gates\/[\d_-]+-manual\/ts-crap\/ts-crap\.json$/);
  const SYNTHETIC = ['web/src/fixture.tsx:10 class field initializers (no constructor in the source)'];

  /** Every function of the fixture as ts-crap.json records it, none of them changed. */
  const FIXTURE_FUNCTIONS = [
    ['h', 2, 2, 1, 1, 0, 0, 2],
    ['Badge', 4, 8, 5, 4, 2, 0.5, 8.125],
    ['Cart.add', 13, 16, 2, 3, 2, 2 / 3, 2.1481481481481484],
    ['Cart.total', 18, 22, 2, 4, 0, 0, 6],
    ['Cart.discount', 24, 24, 2, 1, 0, 0, 6],
    ['outer', 27, 30, 3, 6, 6, 1, 3],
    ['keep (in outer)', 28, 28, 2, 1, 1, 1, 2],
    ['unused', 32, 32, 3, 1, 0, 0, 12],
    ['noop', 34, 34, 1, 0, 0, 1, 1],
    ['first', 36, 36, 2, 1, 1, 1, 2],
  ].map(([name, startLine, endLine, complexity, statements, covered, coverage, crap]) => ({ name, startLine, endLine, complexity, statements, covered, coverage, crap, changed: false }));

  /**
   * ts-crap.json for a run that scored web/src/fixture.tsx, its `unused` function named `unusedAs`.
   * @param {number} limit @param {string} unusedAs @param {boolean} unusedChanged
   */
  const fixtureReport = (limit, unusedAs, unusedChanged) => ({
    limit,
    files: [
      {
        file: 'web/src/fixture.tsx',
        functions: FIXTURE_FUNCTIONS.map((f) => (f.name === 'unused' ? { ...f, name: unusedAs, changed: unusedChanged } : f)),
        synthetic: [{ line: 10, reason: 'class field initializers (no constructor in the source)' }],
      },
    ],
  });
  const UNUSED = { file: 'web/src/fixture.tsx', line: 32, function: 'unused', crap: 12, message: 'unused: CRAP 12.00 >= 10 (complexity 3, coverage 0%)' };

  /** The check's outcome and its ts-crap.json, from a vitest,ts-crap run. @param {ReturnType<typeof crapRepo>} repo */
  async function crapRun(repo) {
    const { result } = await repo.gate(only('vitest,ts-crap'));
    const r = result('ts-crap');
    const report = r.reportPath ? parseJson(readFileSync(join(repo.root, r.reportPath), 'utf8')) : null;
    return { outcome: outcome(r), report };
  }

  /** A run that scored the fixture's changed `unused` (CRAP 12) and nothing else, under a limit above 12. */
  const SCORED = {
    status: 'PASS',
    toolVersion: `@typescript-eslint/typescript-estree ${estree}`,
    findings: [],
    notes: [],
    skipReason: null,
    error: null,
    reportPath: REPORT,
    details: { functionsScored: 1, synthetic: SYNTHETIC, worst: ['12.00 unused (web/src/fixture.tsx:32)'] },
  };
  const FAILED = { ...SCORED, status: 'FAIL', findings: [UNUSED] };
  const SKIPPED = { ...SCORED, status: 'SKIP', skipReason: 'no changed function in the TypeScript packages', details: undefined };

  test.each([
    [
      'a package with no changed source file is not scored; the changed one is',
      () => crapRepo({ packages: ['web', 'api'], change: (r) => r.write('web/src/fixture.tsx', fixtureSource) }),
      FAILED,
      fixtureReport(10, 'unused', true),
    ],
    [
      'a coverage entry with no path is found by its key when the key is not under the repo root',
      () => crapRepo({ vitest: vitestWritingCoverage("JSON.stringify({ 'web/src/fixture.tsx': { ...cov, path: undefined } })") }),
      FAILED,
      fixtureReport(10, 'unused', true),
    ],
    [
      'a change outside every function is SKIP, and the scores are still written',
      () => crapRepo({ change: (r) => r.write('web/src/fixture.tsx', `${oldSource}// the end\n`) }),
      SKIPPED,
      fixtureReport(10, 'unusedOld', false),
    ],
    ['changed functions all under the limit PASS', () => crapRepo({ limit: 13 }), SCORED, fixtureReport(13, 'unused', true)],
  ])('%s', async (_, makeRepo, expected, report) => {
    expect(await crapRun(makeRepo())).toEqual({ outcome: expected, report });
  });

  test('a typescript-estree with no parse function is ERROR', async () => {
    const repo = crapRepo({ emptyParser: true });
    const entry = join(repo.root, 'web/node_modules/@typescript-eslint/typescript-estree/index.js');
    expect((await crapRun(repo)).outcome).toEqual({
      status: 'ERROR',
      toolVersion: null,
      findings: [],
      notes: [],
      skipReason: null,
      error: `@typescript-eslint/typescript-estree ${estree} has no parse function (${entry})`,
      reportPath: null,
      details: undefined,
    });
  });

  // A full run cannot reach this: vitest runs, and hands on coverage for, every package with a change.
  // So the check runs on its own, with a vitest handoff that leaves the package out.
  test('a package with a changed source file but no vitest coverage is ERROR and writes no scores', async () => {
    const repo = crapRepo();
    const outDir = join(repo.root, 'out');
    mkdirSync(outDir);
    const ctx = /** @type {import('../runner/run.mjs').CheckContext} */ (
      /** @type {unknown} */ ({
        repoRoot: repo.root,
        config: { stacks: { typescript: { paths: ['web'] } }, checks: { 'ts-crap': { limit: 10 } } },
        scope: { changes: { 'web/src/fixture.tsx': {} }, deleted: [] },
        outDir,
        results: new Map([['vitest', { check: 'vitest', status: 'PASS' }]]),
        handoffs: new Map([['vitest', []]]),
        rel: (/** @type {string} */ p) => relative(repo.root, p).replaceAll('\\', '/'),
      })
    );
    expect(await tsCrapCheck.run(ctx)).toEqual({ status: 'ERROR', toolVersion: `@typescript-eslint/typescript-estree ${estree}`, error: 'vitest produced no coverage for web' });
    expect(readdirSync(outDir)).toEqual([]);
  });
});
