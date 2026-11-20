import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { logs, readReport, runs } from '../tools/mutation-parity.mjs';

const at = (/** @type {number} */ line) => ({ start: { line, column: 1 }, end: { line, column: 9 } });
/** A mutant at `line` with `status`. */
const mutant = (/** @type {number} */ line, /** @type {string} */ status) => ({ id: String(line), mutatorName: 'Equality', status, location: at(line) });
/** A mutation-testing-elements report holding `files`. */
const report = (/** @type {Record<string, unknown>} */ files) => ({ schemaVersion: '1', thresholds: { high: 80, low: 60 }, files });
/** A report with one file, `path`, whose source is `source`. */
const oneFile = (/** @type {string} */ path, /** @type {string} */ source, /** @type {object[]} */ mutants) => report({ [path]: { language: 'cs', source, mutants } });

/** Writes `files` (relative path → text, or an object written as JSON) into a fresh temp folder. */
function tempFolder(/** @type {Record<string, string | object>} */ files) {
  const dir = mkdtempSync(join(tmpdir(), 'qg-parity-'));
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

/** Runs `fn` and returns what it printed with console.log, one line per call, and the exit code it set. */
function captured(/** @type {() => void} */ fn) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  fn();
  const printed = log.mock.calls.map((c) => c.join(' ')).join('\n');
  return { printed, exitCode: process.exitCode };
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

/** Killed 2, survived 1, no coverage 1: the runner's score is 50.00. */
const calcReport = oneFile('C:/a/src/App/Calc.cs', 'class Calc {}', [mutant(1, 'Killed'), mutant(2, 'Killed'), mutant(3, 'Survived'), mutant(4, 'NoCoverage')]);
const calcRun = (/** @type {string} */ log) => ({ 'stryker-calc.log': log, 'mutation-calc/reports/mutation-report.json': calcReport });

describe('mutation-parity logs', () => {
  test.each([
    {
      name: 'a log whose summary matches the report',
      files: calcRun('Killed: 2 Survived: 1 Timeout: 0\n1 mutants got status NoCoverage.\nThe final mutation score is 50.00 %'),
      printed: "same  calc: killed 2, survived 1, timeout 0, noCoverage 1, ignored 0, compileError 0, score 50.00\n\n1 run(s) match Stryker's own summary, 0 differ",
      exitCode: 0,
    },
    {
      name: 'a log whose summary does not match the report',
      files: calcRun('Killed: 3 Survived: 1 Timeout: 0\nThe final mutation score is 60.00 %'),
      printed:
        "DIFF  calc: killed 2, survived 1, timeout 0, noCoverage 1, ignored 0, compileError 0, score 50.00  (log differs: killed 3, noCoverage 0, score 60.00 vs 50.00)\n\n0 run(s) match Stryker's own summary, 1 differ",
      exitCode: 1,
    },
    {
      name: 'a log that counts the mutants to test instead of killed and survived, from a --mutate run',
      files: calcRun(
        '3 total mutants will be tested\n1 mutants got status NoCoverage.\n5 mutants got status Ignored. Reason: Removed by mutate filter\nThe final mutation score is 50.00 %',
      ),
      printed: "same  calc: tested 3, noCoverage 1, score 50.00 (--mutate run: ignored and compile errors not compared)\n\n1 run(s) match Stryker's own summary, 0 differ",
      exitCode: 0,
    },
    {
      name: 'a log without a score, from a run that did not finish',
      files: calcRun('Killed: 2 Survived: 1 Timeout: 0'),
      printed: "calc: the log has no summary or score (the run did not finish); skipped\n\n0 run(s) match Stryker's own summary, 0 differ",
      exitCode: 0,
    },
    {
      name: 'a log with a score but no counts',
      files: calcRun('The final mutation score is 50.00 %'),
      printed: "calc: the log has no summary or score (the run did not finish); skipped\n\n0 run(s) match Stryker's own summary, 0 differ",
      exitCode: 0,
    },
    {
      name: 'a log with no matching report, which is skipped',
      files: { 'stryker-calc.log': 'Killed: 2 Survived: 1 Timeout: 0\nThe final mutation score is 50.00 %', 'notes.txt': 'not a log' },
      printed: "\n0 run(s) match Stryker's own summary, 0 differ",
      exitCode: 0,
    },
  ])('$name', ({ files, printed, exitCode }) => {
    const dir = tempFolder(files);
    expect(captured(() => logs(dir))).toEqual({ printed, exitCode });
  });
});

describe('mutation-parity runs', () => {
  const path = 'C:/a/src/App/Calc.cs';
  test.each([
    {
      name: 'a file missing from the old report is not compared',
      older: oneFile('C:/a/src/App/Other.cs', 'class Calc {}', [mutant(1, 'Killed')]),
      newer: oneFile(path, 'class Calc {}', [mutant(1, 'Survived')]),
      printed: 'identical files 0 (0 changed since), mutants compared 0, different status 0',
    },
    {
      name: 'a file whose source changed is counted, not compared',
      older: oneFile(path, 'class Calc {}', [mutant(1, 'Killed')]),
      newer: oneFile(path, 'class Calc { }', [mutant(1, 'Survived')]),
      printed: 'identical files 0 (1 changed since), mutants compared 0, different status 0',
    },
    {
      name: 'mutants Ignored in either run, or missing from the old one, are skipped',
      older: oneFile(path, 'class Calc {}', [mutant(1, 'Ignored'), mutant(2, 'Killed'), mutant(3, 'Killed')]),
      newer: oneFile(path, 'class Calc {}', [mutant(1, 'Survived'), mutant(2, 'Ignored'), mutant(3, 'Killed'), mutant(4, 'Survived')]),
      printed: 'identical files 1 (0 changed since), mutants compared 1, different status 0',
    },
  ])('$name', ({ older, newer, printed }) => {
    const dir = tempFolder({ 'old.json': older, 'new.json': newer });
    expect(captured(() => runs(join(dir, 'old.json'), join(dir, 'new.json')))).toEqual({ printed, exitCode: undefined });
  });
});

describe('mutation-parity readReport', () => {
  test.each([
    { name: 'a report with no files', content: { schemaVersion: '1' }, message: 'the report has no files' },
    { name: 'a file with no source', content: report({ 'src/Calc.cs': { mutants: [] } }), message: 'src/Calc.cs has no source or mutants list' },
    { name: 'a file with no mutants list', content: report({ 'src/Calc.cs': { source: '' } }), message: 'src/Calc.cs has no source or mutants list' },
  ])('$name stops the tool naming the report', ({ content, message }) => {
    const file = join(tempFolder({ 'report.json': content }), 'report.json');
    expect(() => readReport(file)).toThrow(new Error(`${file}: ${message}`));
  });
});
