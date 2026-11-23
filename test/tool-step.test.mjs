import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';
import { listOf, number, shape } from '../runner/decode.mjs';
import { toolStep } from '../runner/tool-step.mjs';

const report = shape({ counts: listOf(number) });

/**
 * A check context whose tool is semgrep 1.2.3 and whose exec is a fake run: it records each call
 * and answers with `run`, after `write` (if given) has written the report.
 * @param {{ exitCode?: number | null, stdout?: string, stderr?: string }} [run]
 * @param {(call: { command: string[], args: string[] }) => void} [write]
 */
function fakeContext(run = {}, write) {
  const outDir = mkdtempSync(join(tmpdir(), 'qg-tool-step-'));
  /** @type {{ command: string[], args: string[], options: unknown }[]} */
  const calls = [];
  const ctx = {
    outDir,
    rel: (/** @type {string} */ p) => relative(outDir, p).replaceAll('\\', '/'),
    tool: (/** @type {string} */ name) => Promise.resolve({ command: [`/bin/${name}`, '--lead'], version: '1.2.3' }),
    /** @param {string[]} command @param {string[]} args @param {unknown} [options] */
    exec: (command, args, options) => {
      calls.push({ command, args, options });
      write?.({ command, args });
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false, survivors: [], durationMs: 1, commandLine: 'x', ...run });
    },
  };
  return { ctx, calls, outDir };
}

/** A fake context whose every run says its first argument on stderr, and writes no report. */
function sayingContext() {
  const { ctx, outDir } = fakeContext();
  /** @param {string[]} command @param {string[]} args */
  const exec = (command, args) => ctx.exec(command, args).then((run) => ({ ...run, stderr: args[0] }));
  return { ctx: { ...ctx, exec }, outDir };
}

/** A fake exec's report writer: writes `text` to the path after --output. @param {string} text */
const writes = (text) => (/** @type {{ args: string[] }} */ { args }) => writeFileSync(args[args.indexOf('--output') + 1], text);

describe('toolStep', () => {
  test("an outcome carries the tool's version; one returned before reportAt has no reportPath", async () => {
    const { ctx, calls } = fakeContext();
    const outcome = await toolStep(ctx, 'semgrep', () => ({ status: 'SKIP', skipReason: 'nothing to scan' }));
    expect(outcome).toEqual({ status: 'SKIP', skipReason: 'nothing to scan', toolVersion: 'semgrep 1.2.3' });
    expect(calls).toEqual([]);
  });

  test('reportAt names a file in the output folder, and an outcome carries its path once the file is there', async () => {
    const { ctx, outDir } = fakeContext();
    /** @type {string[]} */
    const files = [];
    const outcome = await toolStep(ctx, 'semgrep', (step) => {
      files.push(step.reportAt('semgrep.json'));
      writeFileSync(join(outDir, 'semgrep.json'), '{}');
      return { status: 'PASS' };
    });
    expect(files).toEqual([join(outDir, 'semgrep.json')]);
    expect(outcome).toEqual({ status: 'PASS', toolVersion: 'semgrep 1.2.3', reportPath: 'semgrep.json' });
  });

  test.each([
    { name: 'the check returns', run: { exitCode: 0 }, ended: { status: 'PASS' } },
    { name: 'a step ends the check', run: { exitCode: 2, stderr: 'crashed' }, ended: { status: 'ERROR', error: 'semgrep exited 2: crashed' } },
  ])('an outcome does not point at a report the run never wrote: $name', async ({ run, ended }) => {
    const { ctx } = fakeContext(run);
    const outcome = await toolStep(ctx, 'semgrep', async (step) => {
      step.reportAt('semgrep.json');
      await step.exec([], { exitCodes: [0] });
      return { status: 'PASS' };
    });
    expect(outcome).toEqual({ ...ended, toolVersion: 'semgrep 1.2.3' });
  });

  test("exec runs the tool's command with the args and options, and hands back a run whose exit code is in the table", async () => {
    const { ctx, calls } = fakeContext({ exitCode: 1, stdout: 'out' });
    /** @type {unknown[]} */
    const seen = [];
    await toolStep(ctx, 'semgrep', async (step) => {
      const run = await step.exec(['scan', '--', 'a.ts'], { exitCodes: [0, 1], env: { X: '1' }, cwd: '/work' });
      seen.push(run.exitCode, run.stdout);
      return { status: 'PASS' };
    });
    expect(seen).toEqual([1, 'out']);
    expect(calls).toEqual([{ command: ['/bin/semgrep', '--lead'], args: ['scan', '--', 'a.ts'], options: { env: { X: '1' }, cwd: '/work' } }]);
  });

  test.each([
    { name: 'stdout, then stderr', run: { stdout: 'scanning\n', stderr: 'fatal: bad config\n' }, error: 'semgrep exited 7: scanning\nfatal: bad config' },
    { name: 'stdout alone', run: { stdout: 'out of memory\n' }, error: 'semgrep exited 7: out of memory' },
    { name: 'stderr alone', run: { stderr: '\nfatal\n' }, error: 'semgrep exited 7: fatal' },
    { name: 'nothing', run: {}, error: 'semgrep exited 7: ' },
    {
      name: 'the last 15 lines',
      run: { stdout: Array.from({ length: 10 }, (_, i) => `out ${i}`).join('\n'), stderr: Array.from({ length: 10 }, (_, i) => `err ${i}`).join('\n') },
      error: `semgrep exited 7: out 5\nout 6\nout 7\nout 8\nout 9\nerr 0\nerr 1\nerr 2\nerr 3\nerr 4\nerr 5\nerr 6\nerr 7\nerr 8\nerr 9`,
    },
  ])('an exit code not in the table is ERROR quoting $name, and the check stops there', async ({ run, error }) => {
    const { ctx } = fakeContext({ exitCode: 7, ...run });
    let continued = false;
    const outcome = await toolStep(ctx, 'semgrep', async (step) => {
      step.reportAt('semgrep.json');
      await step.exec([], { exitCodes: [0, 1] });
      continued = true;
      return { status: 'PASS' };
    });
    expect(outcome).toEqual({ status: 'ERROR', error, toolVersion: 'semgrep 1.2.3' });
    expect(continued).toBe(false);
  });

  test('a run killed by a signal (no exit code) is ERROR', async () => {
    const { ctx } = fakeContext({ exitCode: null });
    const outcome = await toolStep(ctx, 'semgrep', async (step) => {
      await step.exec([], { exitCodes: [0] });
      return { status: 'PASS' };
    });
    expect(outcome).toEqual({ status: 'ERROR', error: 'semgrep exited null: ', toolVersion: 'semgrep 1.2.3' });
  });

  test('readReport decodes the report the run wrote', async () => {
    const { ctx } = fakeContext({}, writes('{"counts":[1,2]}'));
    const outcome = await toolStep(ctx, 'semgrep', async (step) => {
      const file = step.reportAt('semgrep.json');
      await step.exec(['--output', file], { exitCodes: [0] });
      return { status: 'PASS', details: step.readReport(report) };
    });
    expect(outcome).toEqual({ status: 'PASS', details: { counts: [1, 2] }, toolVersion: 'semgrep 1.2.3', reportPath: 'semgrep.json' });
  });

  test.each([
    { name: 'is not JSON', text: 'not json', error: `semgrep report cannot be read: Unexpected token 'o', "not json" is not valid JSON` },
    { name: 'has the wrong shape', text: '{"counts":["x"]}', error: 'semgrep report cannot be read: /counts/0: must be number in "x"' },
  ])('a report that $name is ERROR, and the check stops there', async ({ text, error }) => {
    const { ctx } = fakeContext({}, writes(text));
    const outcome = await toolStep(ctx, 'semgrep', async (step) => {
      const file = step.reportAt('semgrep.json');
      await step.exec(['--output', file], { exitCodes: [0] });
      step.readReport(report);
      return { status: 'PASS' };
    });
    expect(outcome).toEqual({ status: 'ERROR', error, toolVersion: 'semgrep 1.2.3', reportPath: 'semgrep.json' });
  });

  test('a report the run did not write is ERROR quoting the exit code and the output of the last run', async () => {
    const { ctx } = fakeContext({ exitCode: 3, stdout: 'scanning\n', stderr: 'out of memory\n' });
    const outcome = await toolStep(ctx, 'semgrep', async (step) => {
      step.reportAt('semgrep.json');
      await step.exec(['--version']);
      await step.exec(['scan']);
      return { status: 'PASS', details: step.readReport(report) };
    });
    expect(outcome).toEqual({ status: 'ERROR', error: 'semgrep wrote no report (exit 3): scanning\nout of memory', toolVersion: 'semgrep 1.2.3' });
  });

  test('readReport before any run is a mistake in the check, and throws', async () => {
    const { ctx } = fakeContext();
    await expect(toolStep(ctx, 'semgrep', (step) => (step.reportAt('semgrep.json'), { status: 'PASS', details: step.readReport(report) }))).rejects.toThrow(
      new Error('semgrep: readReport before exec'),
    );
  });

  test.each([
    { name: "reportAt's file", file: undefined },
    { name: "a part's own file", file: join(tmpdir(), 'scans-commits.json') },
  ])('readReport of $name before reportAt is a mistake in the check, and throws', async ({ file }) => {
    const { ctx } = fakeContext();
    await expect(toolStep(ctx, 'semgrep', (step) => ({ status: 'PASS', details: step.readReport(report, file) }))).rejects.toThrow(
      new Error('semgrep: readReport before reportAt'),
    );
  });

  test("the tool is resolved before the check's own code, and a failure to resolve it throws", async () => {
    const { ctx } = fakeContext();
    const missing = new Error('semgrep is not installed');
    ctx.tool = () => Promise.reject(missing);
    let ran = false;
    const run = toolStep(ctx, 'semgrep', () => {
      ran = true;
      return Promise.resolve({ status: 'SKIP', skipReason: 'nothing to scan' });
    });
    await expect(run).rejects.toBe(missing);
    expect(ran).toBe(false);
  });

  test('without an exit-code table, exec hands back every run, a killed one included', async () => {
    const { ctx } = fakeContext({ exitCode: null, stdout: 'out' });
    const outcome = await toolStep(ctx, 'semgrep', async (step) => {
      const run = await step.exec([]);
      return { status: 'PASS', details: { exitCode: run.exitCode, stdout: run.stdout } };
    });
    expect(outcome).toEqual({ status: 'PASS', details: { exitCode: null, stdout: 'out' }, toolVersion: 'semgrep 1.2.3' });
  });

  test('quote gives the output an ERROR quotes, for a check that writes its own message', async () => {
    const { ctx } = fakeContext({ exitCode: 3, stdout: 'Build started.', stderr: 'host crashed\n' });
    const outcome = await toolStep(ctx, 'semgrep', async (step) => {
      const run = await step.exec([]);
      return { status: 'FAIL', findings: [{ message: `exited ${run.exitCode}: ${step.quote(run)}` }] };
    });
    expect(outcome).toEqual({ status: 'FAIL', findings: [{ message: 'exited 3: Build started.\nhost crashed' }], toolVersion: 'semgrep 1.2.3' });
  });

  test.each([
    { name: 'fail ends the check with its ERROR', end: 'fail', ended: { status: 'ERROR', error: 'web/tsconfig.json: TS5058: no such file' } },
    { name: 'skip ends the check with its SKIP', end: 'skip', ended: { status: 'SKIP', skipReason: 'web/tsconfig.json: TS5058: no such file' } },
  ])('$name, from wherever in the check it is called', async ({ end, ended }) => {
    const { ctx } = fakeContext();
    const checkProject = (/** @type {import('../runner/tool-step.mjs').ToolStep} */ step) => step[/** @type {'fail' | 'skip'} */ (end)]('web/tsconfig.json: TS5058: no such file');
    let continued = false;
    const outcome = await toolStep(ctx, 'semgrep', (step) => {
      step.reportAt('semgrep.json');
      checkProject(step);
      continued = true;
      return { status: 'PASS' };
    });
    expect(outcome).toEqual({ ...ended, toolVersion: 'semgrep 1.2.3' });
    expect(continued).toBe(false);
  });

  describe('errorDetails: the details every ERROR the step ends the check with carries', () => {
    const planned = { target: 'all critical paths', files: ['a.cs'] };
    test.each([
      { name: 'an exit code not in the table', run: { exitCode: 2, stderr: 'crashed' }, write: undefined, error: 'semgrep exited 2: crashed' },
      { name: 'a report the run did not write', run: { exitCode: 0, stderr: 'odd' }, write: undefined, error: 'semgrep wrote no report (exit 0): odd' },
      { name: 'a report that cannot be read', run: { exitCode: 0 }, write: writes('[]'), error: 'semgrep report cannot be read: (root): must be object in []' },
    ])('$name', async ({ run, write, error }) => {
      const { ctx } = fakeContext(run, write);
      const outcome = await toolStep(ctx, 'semgrep', async (step) => {
        const file = step.reportAt('semgrep.json');
        step.errorDetails(planned);
        await step.exec(['--output', file], { exitCodes: [0] });
        return { status: 'PASS', details: step.readReport(report) };
      });
      expect(outcome).toEqual({ status: 'ERROR', error, details: planned, toolVersion: 'semgrep 1.2.3', ...(write ? { reportPath: 'semgrep.json' } : {}) });
    });

    test("fail's ERROR, and one inside a part, carry them too", async () => {
      const { ctx } = fakeContext();
      const failed = await toolStep(ctx, 'semgrep', (step) => {
        step.errorDetails(planned);
        return step.fail('found nothing');
      });
      const inPart = await toolStep(ctx, 'semgrep', (step) => {
        step.errorDetails(planned);
        return step.within('commits scan', () => step.fail('found nothing'));
      });
      expect([failed, inPart]).toEqual([
        { status: 'ERROR', error: 'found nothing', details: planned, toolVersion: 'semgrep 1.2.3' },
        { status: 'ERROR', error: 'commits scan: found nothing', details: planned, toolVersion: 'semgrep 1.2.3' },
      ]);
    });

    test('a SKIP, an outcome the check returns, and an ERROR before errorDetails do not carry them', async () => {
      const { ctx } = fakeContext({ exitCode: 2, stderr: 'crashed' });
      const skipped = await toolStep(ctx, 'semgrep', (step) => {
        step.errorDetails(planned);
        return step.skip('no valid licence');
      });
      const returned = await toolStep(ctx, 'semgrep', (step) => {
        step.errorDetails(planned);
        return { status: 'ERROR', error: 'its own' };
      });
      const before = await toolStep(ctx, 'semgrep', async (step) => {
        await step.exec([], { exitCodes: [0] });
        step.errorDetails(planned);
        return { status: 'PASS' };
      });
      expect([skipped, returned, before]).toEqual([
        { status: 'SKIP', skipReason: 'no valid licence', toolVersion: 'semgrep 1.2.3' },
        { status: 'ERROR', error: 'its own', toolVersion: 'semgrep 1.2.3' },
        { status: 'ERROR', error: 'semgrep exited 2: crashed', toolVersion: 'semgrep 1.2.3' },
      ]);
    });
  });

  describe('within a part of the check (one of several runs)', () => {
    test("a step's ERROR names the part, and the check stops there", async () => {
      const { ctx } = fakeContext({ exitCode: 2, stderr: 'fatal: bad revision' });
      let continued = false;
      const outcome = await toolStep(ctx, 'semgrep', async (step) => {
        step.reportAt('semgrep.json');
        await step.within('commits scan', () => step.exec([], { exitCodes: [0] }));
        continued = true;
        return { status: 'PASS' };
      });
      expect(outcome).toEqual({ status: 'ERROR', error: 'commits scan: semgrep exited 2: fatal: bad revision', toolVersion: 'semgrep 1.2.3' });
      expect(continued).toBe(false);
    });

    test('a SKIP ends the check as it is: the part names only ERRORs', async () => {
      const { ctx } = fakeContext();
      const outcome = await toolStep(ctx, 'semgrep', (step) => step.within('review of Calc.cs', () => step.skip('no valid licence')));
      expect(outcome).toEqual({ status: 'SKIP', skipReason: 'no valid licence', toolVersion: 'semgrep 1.2.3' });
    });

    test("hands back the part's value, and throws on what the part throws that is not a step's ERROR", async () => {
      const { ctx } = fakeContext();
      const bug = new Error('bug');
      /** @type {unknown[]} */
      const seen = [];
      const run = toolStep(ctx, 'semgrep', async (step) => {
        seen.push(await step.within('staged scan', () => 42));
        return step.within('unstaged scan', () => Promise.reject(bug));
      });
      await expect(run).rejects.toBe(bug);
      expect(seen).toEqual([42]);
    });

    test("readReport reads the part's own report, and the outcome keeps the check's reportPath", async () => {
      const { ctx, outDir } = fakeContext({}, writes('{"counts":[3]}'));
      const scan = join(outDir, 'scans-commits.json');
      const outcome = await toolStep(ctx, 'semgrep', async (step) => {
        const merged = step.reportAt('semgrep.json');
        await step.exec(['--output', scan], { exitCodes: [0] });
        const details = step.readReport(report, scan);
        writeFileSync(merged, JSON.stringify(details));
        return { status: 'PASS', details };
      });
      expect(outcome).toEqual({ status: 'PASS', details: { counts: [3] }, toolVersion: 'semgrep 1.2.3', reportPath: 'semgrep.json' });
    });

    test("a part's report that cannot be read is ERROR naming the part", async () => {
      const { ctx, outDir } = fakeContext({}, writes('[]'));
      const scan = join(outDir, 'scans-commits.json');
      const outcome = await toolStep(ctx, 'semgrep', (step) =>
        step.within('commits scan', async () => {
          step.reportAt('semgrep.json');
          await step.exec(['--output', scan], { exitCodes: [0] });
          return { status: 'PASS', details: step.readReport(report, scan) };
        }),
      );
      expect(outcome).toEqual({ status: 'ERROR', error: 'commits scan: semgrep report cannot be read: (root): must be object in []', toolVersion: 'semgrep 1.2.3' });
    });

    test("a part's report the run did not write is ERROR naming the part", async () => {
      const { ctx, outDir } = fakeContext({ exitCode: 0, stderr: 'odd' });
      const outcome = await toolStep(ctx, 'semgrep', (step) =>
        step.within('commits scan', async () => {
          step.reportAt('semgrep.json');
          await step.exec([]);
          return { status: 'PASS', details: step.readReport(report, join(outDir, 'scans-commits.json')) };
        }),
      );
      expect(outcome).toEqual({ status: 'ERROR', error: 'commits scan: semgrep wrote no report (exit 0): odd', toolVersion: 'semgrep 1.2.3' });
    });

    test('parts that run side by side each quote their own run when their report is missing', async () => {
      const { ctx, outDir } = sayingContext();
      /** @type {() => void} */
      let secondRan = () => {};
      const second = new Promise((resolve) => (secondRan = () => resolve(undefined)));
      const outcome = await toolStep(ctx, 'semgrep', async (step) => {
        step.reportAt('semgrep.json');
        await Promise.all([
          step.within('first', async () => {
            await step.exec(['first']);
            await second;
            return step.readReport(report, join(outDir, 'first.json'));
          }),
          step.within('second', async () => {
            await step.exec(['second']);
            secondRan();
          }),
        ]);
        return { status: 'PASS' };
      });
      expect(outcome).toEqual({ status: 'ERROR', error: 'first: semgrep wrote no report (exit 0): first', toolVersion: 'semgrep 1.2.3' });
    });

    test("a part with no run of its own quotes the check's last run, and after the parts the check quotes the last of theirs", async () => {
      const { ctx, outDir } = sayingContext();
      /** @type {string[]} */
      const errors = [];
      const outcome = await toolStep(ctx, 'semgrep', async (step) => {
        step.reportAt('semgrep.json');
        await step.exec(['whole']);
        await step.within('reading', () => step.readReport(report, join(outDir, 'missing.json'))).catch((/** @type {Error} */ e) => errors.push(e.message));
        await step.within('scan', () => step.exec(['scan']));
        return { status: 'PASS', details: step.readReport(report) };
      });
      expect([errors, outcome]).toEqual([
        ['reading: semgrep wrote no report (exit 0): whole'],
        { status: 'ERROR', error: 'semgrep wrote no report (exit 0): scan', toolVersion: 'semgrep 1.2.3' },
      ]);
    });
  });

  describe('a tool the check resolves itself', () => {
    const dotnet = { label: 'dotnet', command: ['/sdk/dotnet'], toolVersion: 'dotnet 10.0.400' };

    test('is resolved before the check\'s own code, and its toolVersion and command are used', async () => {
      const { ctx, calls } = fakeContext();
      /** @type {string[]} */
      const order = [];
      const resolve = () => {
        order.push('resolve');
        return dotnet;
      };
      const outcome = await toolStep(ctx, resolve, async (step) => {
        order.push('body');
        await step.exec(['test'], { exitCodes: [0] });
        return { status: 'PASS' };
      });
      expect(order).toEqual(['resolve', 'body']);
      expect(calls).toEqual([{ command: ['/sdk/dotnet'], args: ['test'], options: {} }]);
      expect(outcome).toEqual({ status: 'PASS', toolVersion: 'dotnet 10.0.400' });
    });

    test('is taken as it is, already resolved, as well as through a resolver', async () => {
      const { ctx, calls } = fakeContext({ exitCode: 2, stdout: 'crashed' });
      const outcome = await toolStep(ctx, dotnet, async (step) => {
        await step.exec(['test'], { exitCodes: [0] });
        return { status: 'PASS' };
      });
      expect(calls).toEqual([{ command: ['/sdk/dotnet'], args: ['test'], options: {} }]);
      expect(outcome).toEqual({ status: 'ERROR', error: 'dotnet exited 2: crashed', toolVersion: 'dotnet 10.0.400' });
    });

    test.each([
      { name: 'an exit code not in the table', write: undefined, error: 'web: tsc exited 2: crashed', written: {} },
      { name: 'a report that cannot be read', write: writes('not json'), error: `web: tsc report cannot be read: Unexpected token 'o', "not json" is not valid JSON`, written: { reportPath: 'tsc.json' } },
    ])('names it by its label in the ERROR of $name', async ({ write, error, written }) => {
      const { ctx } = fakeContext({ exitCode: write ? 0 : 2, stdout: 'crashed' }, write);
      const tsc = { label: 'web: tsc', command: ['tsc'], toolVersion: 'typescript 5.6.3' };
      const outcome = await toolStep(ctx, () => Promise.resolve(tsc), async (step) => {
        const file = step.reportAt('tsc.json');
        await step.exec(['--output', file], { exitCodes: [0] });
        return { status: 'PASS', details: step.readReport(report) };
      });
      expect(outcome).toEqual({ status: 'ERROR', error, toolVersion: 'typescript 5.6.3', ...written });
    });

    test('a failure to resolve it throws, and the check\'s own code does not run', async () => {
      const { ctx } = fakeContext();
      const missing = new Error('dotnet is not installed');
      let ran = false;
      const run = toolStep(ctx, () => Promise.reject(missing), () => {
        ran = true;
        return Promise.resolve({ status: 'PASS' });
      });
      await expect(run).rejects.toBe(missing);
      expect(ran).toBe(false);
    });
  });

  test("an error the check's own code throws is not turned into an outcome", async () => {
    const { ctx } = fakeContext();
    const bug = new Error('bug');
    await expect(toolStep(ctx, 'semgrep', () => Promise.reject(bug))).rejects.toBe(bug);
  });
});
