// Fake tools for gateRepo: script bodies that stand in for a pinned tool. Each body sees `args`,
// `arg(flag)`, `fs` and `path` (see gateRepo).

import { PINNED } from '../../runner/pins.mjs';

/** A fake tool that prints `text`, whatever it is asked. @param {string} text */
export const prints = (text) => `console.log(${JSON.stringify(text)});`;

/** gitleaks, semgrep and cs that print their pinned version, whatever they are asked. */
export const AT_PIN = Object.fromEntries(/** @type {const} */ (['gitleaks', 'semgrep', 'cs']).map((name) => [name, prints(PINNED[name].version)]));

/** Fake gitleaks 8.30.1 runs, by what they do; `old` is a gitleaks at another version. */
export const GITLEAKS = {
  clean: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
fs.writeFileSync(arg('--report-path'), '[]'); process.exit(0);`,
  leak: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
fs.writeFileSync(arg('--report-path'), JSON.stringify([{ RuleID: 'aws-access-token', Description: 'AWS key', File: 'app/src/Demo.Core/Keys.cs', StartLine: 3, Commit: '', Secret: 'REDACTED' }]));
process.exit(2);`,
  leakInDir: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
if (args[0] !== 'dir') { fs.writeFileSync(arg('--report-path'), '[]'); process.exit(0); }
fs.writeFileSync(arg('--report-path'), JSON.stringify([{ RuleID: 'aws-access-token', Description: 'AWS key', File: args.at(-1), StartLine: 1, Commit: '', Fingerprint: args.at(-1) + ':aws-access-token:1' }]));
process.exit(2);`,
  swallowedError: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
console.error('\\x1b[90m7:01PM\\x1b[0m \\x1b[31mERR\\x1b[0m [git] warning: LF will be replaced by CRLF error="stderr is not empty"');
fs.writeFileSync(arg('--report-path'), '[]'); process.exit(0);`,
  garbage: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
fs.writeFileSync(arg('--report-path'), 'not json'); process.exit(0);`,
  noFile: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
fs.writeFileSync(arg('--report-path'), JSON.stringify([{ RuleID: 'aws-access-token', Description: 'AWS key', Commit: '' }])); process.exit(2);`,
  slow: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
setTimeout(() => {}, 60000);`,
  old: `console.log('8.18.0');`,
  crash: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
console.error('fatal: bad revision'); process.exit(1);`,
};

/**
 * A fake osv-scanner 2.7.1 that writes `report` as its JSON report (or `text` verbatim in its
 * place; `text: null` writes no report), writes `stderr` and `stdout` and exits `code`.
 * @param {{ report?: unknown, text?: string | null, code?: number, stderr?: string, stdout?: string }} [options]
 */
export const osvTool = ({ report = { results: [] }, text = JSON.stringify(report), code = 0, stderr = '', stdout = '' } = {}) => `if (args[0] === '--version') { console.log('osv-scanner version: 2.7.1'); process.exit(0); }
${text === null ? '' : `fs.writeFileSync(arg('--output-file'), ${JSON.stringify(text)});`}
process.stderr.write(${JSON.stringify(stderr)}); process.stdout.write(${JSON.stringify(stdout)}); process.exitCode = ${code};`;

/**
 * A fake jscpd 5.4.2 that writes `report` as its JSON report (or `text` verbatim in its place;
 * `text: null` writes no report), writes `stdout` and `stderr` and exits `code`.
 * @param {{ report?: unknown, text?: string | null, code?: number, stdout?: string, stderr?: string }} options
 */
export const jscpdTool = ({ report, text = JSON.stringify(report), code = 0, stdout = '', stderr = '' }) => `if (args[0] === '--version') { console.log('jscpd 5.4.2'); process.exit(0); }
${text === null ? '' : jscpdWrites(text)}
process.stderr.write(${JSON.stringify(stderr)}); process.stdout.write(${JSON.stringify(stdout)}); process.exitCode = ${code};`;

/** The fake jscpd's lines that write `text` as its report. @param {string} text */
const jscpdWrites = (text) => `const dir = arg('--output');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'jscpd-report.json'), ${JSON.stringify(text)});`;

/** A jscpd clone of 12 lines between Calc.cs and Other.cs. @param {boolean} isNew */
export const clone = (isNew) => ({
  lines: 12,
  isNew,
  firstFile: { name: 'app/src/Demo.Core/Calc.cs', start: 10, end: 21 },
  secondFile: { name: 'app/src/Demo.Core/Other.cs', start: 3, end: 14 },
});

/** A dotnet tool manifest that pins Stryker.NET 5.0.0. */
export const MANIFEST = JSON.stringify({ version: 1, isRoot: true, tools: { 'dotnet-stryker': { version: '5.0.0', commands: ['dotnet-stryker'] } } });

/**
 * A fake Stryker.NET: prints its banner, then writes a mutation-testing-elements report with the
 * given mutants for every file it was asked to mutate (`-m **\/<path>`). `version: null` prints no
 * banner; `report` is written as the report's text in place of the report (`report: null`, or
 * exit 1, writes none); `stderr` is printed to stderr after the banner.
 * @param {{ mutants?: object[], exit?: number, thresholds?: object, files?: string[] | null, version?: string | null, extra?: Record<string, object[]>, report?: string | null, stderr?: string }} o
 */
export const strykerNet = (o = {}) => `${o.version === null ? '' : `console.log('Version: ${o.version ?? '5.0.0'}');`}
${o.stderr === undefined ? '' : `process.stderr.write(${JSON.stringify(o.stderr)});`}
const globs = args.flatMap((a, i) => (args[i - 1] === '-m' ? [a] : []));
const files = ${JSON.stringify(o.files ?? null)} ?? globs.map((g) => g.replace(/^\\*\\*\\//, ''));
const report = { schemaVersion: '2', thresholds: ${JSON.stringify(o.thresholds ?? { high: 100, low: 100 })},
  files: Object.fromEntries([...files.map((f) => [f, ${JSON.stringify(o.mutants ?? [])}]), ...Object.entries(${JSON.stringify(o.extra ?? {})})]
    .map(([f, mutants]) => [path.join(process.cwd(), '..', f), { language: 'cs', source: '', mutants }])) };
const out = path.join(arg('-O'), 'reports');
fs.mkdirSync(out, { recursive: true });
${reportWrite(o)}
process.exit(${o.exit ?? 0});`;

/**
 * The fake Stryker.NET's line that writes its report, or none.
 * @param {{ exit?: number, report?: string | null }} o
 */
function reportWrite({ exit, report }) {
  if (exit === 1 || report === null) return '';
  return `fs.writeFileSync(path.join(out, 'mutation-report.json'), ${report === undefined ? 'JSON.stringify(report)' : JSON.stringify(report)});`;
}

/** A mutant in a mutation-testing-elements report. */
export const mutant = (/** @type {string} */ status, line = 12, mutatorName = 'Equality') => ({ id: `${line}${status}`, mutatorName, status, location: { start: { line, column: 4 }, end: { line, column: 9 } } });
