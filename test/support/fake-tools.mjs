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
