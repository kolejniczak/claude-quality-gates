// Fake tools for gateRepo: script bodies that stand in for a pinned tool. Each body sees `args`,
// `arg(flag)`, `fs` and `path` (see gateRepo).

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
