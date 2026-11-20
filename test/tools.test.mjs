import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

/** Runs tools/<tool> with `args`, where each object argument is written to a JSON file first. */
function runTool(/** @type {string} */ tool, /** @type {(string | object)[]} */ args) {
  const dir = mkdtempSync(join(tmpdir(), 'qg-tool-'));
  const paths = args.map((a, i) => {
    if (typeof a === 'string') return a;
    const p = join(dir, `${i}.json`);
    writeFileSync(p, JSON.stringify(a));
    return p;
  });
  const run = spawnSync(process.execPath, [fileURLToPath(new URL(`../tools/${tool}`, import.meta.url)), ...paths], { encoding: 'utf8' });
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
}

const at = (/** @type {number} */ line) => ({ start: { line, column: 1 }, end: { line, column: 9 } });
/** A mutation-testing-elements report with one file holding `mutants`. */
const mutationReport = (/** @type {object[]} */ mutants) => ({ schemaVersion: '1', thresholds: { high: 80, low: 60 }, files: { 'C:/a/src/App/Calc.cs': { language: 'cs', source: 'class Calc {}', mutants } } });

describe('mutation-parity runs', () => {
  test('compares the statuses of mutants in identical files, matched by location and mutator', () => {
    const older = mutationReport([
      { id: '1', mutatorName: 'Equality', status: 'Killed', location: at(1) },
      { id: '2', mutatorName: 'Arithmetic', replacement: '-', status: 'Survived', location: at(2) },
    ]);
    const newer = mutationReport([
      { id: '1', mutatorName: 'Equality', status: 'Killed', location: at(1) },
      { id: '2', mutatorName: 'Arithmetic', replacement: '-', status: 'Killed', location: at(2) },
    ]);
    const run = runTool('mutation-parity.mjs', ['runs', older, newer]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('identical files 1 (0 changed since), mutants compared 2, different status 1');
    expect(run.stdout).toContain('  src/App/Calc.cs 2:1-2:9 Arithmetic -: Survived -> Killed');
  });

  test('a mutant without a location stops the tool naming it', () => {
    const run = runTool('mutation-parity.mjs', ['runs', mutationReport([{ id: '1', mutatorName: 'Equality', status: 'Killed' }]), mutationReport([])]);
    expect(run.code).not.toBe(0);
    expect(run.stderr).toMatch(/Calc\.cs has a mutant without id, status, mutatorName or location/);
  });

  test('without a known command and its arguments, it prints the usage and exits 2', () => {
    expect(runTool('mutation-parity.mjs', ['runs', 'old.json'])).toEqual({
      code: 2,
      stdout: '',
      stderr: 'usage: mutation-parity.mjs logs <metricsDir> | runs <oldReport.json> <newReport.json>\n',
    });
  });
});

describe('semgrep-trial', () => {
  test('summarises scanned files, parse errors and findings', () => {
    const run = runTool('semgrep-trial.mjs', [
      {
        version: '1.99.0',
        paths: { scanned: ['src/A.cs', 'src/B.cs'] },
        results: [{ check_id: 'cs.rule', path: 'src/A.cs', start: { line: 3 }, extra: { severity: 'WARNING', message: 'look here\nmore' } }],
        errors: [{ type: ['PartialParsing', [{ path: 'src/B.cs' }]], message: 'partial' }],
      },
    ]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('semgrep 1.99.0: 2 C# files scanned, 1 parsed without errors (50.0%)');
    expect(run.stdout).toContain('errors by type: {"PartialParsing":1}');
    expect(run.stdout).toContain('  WARNING cs.rule  src/A.cs:3  look here\n');
  });

  test('a result without a path or line is an error, not a line about "undefined"', () => {
    const run = runTool('semgrep-trial.mjs', [{ results: [{ check_id: 'cs.rule' }], errors: [] }]);
    expect(run.code).toBe(2);
    expect(run.stderr).toMatch(/cannot be read: \/results\/0\/path: is missing in \{"check_id":"cs\.rule"\}/);
  });
});
