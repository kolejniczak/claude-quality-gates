import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { init } from '../runner/init/init.mjs';
import { PINNED } from '../runner/exec.mjs';
import { validate } from '../runner/json-schema.mjs';
import { parseJson } from '../runner/json.mjs';
import { osvTool } from './support/fake-tools.mjs';
import { makeRepo } from './support/git-repo.mjs';
import { pathTools } from './support/path-tools.mjs';
import { matching } from './support/match.mjs';

const NOW = new Date('2026-11-23T10:00:00Z');
const SCHEMA = parseJson(readFileSync('schema/quality-gates.schema.json', 'utf8'));

// tempo's .NET tool manifest, byte for byte (no newline at the end).
const TEMPO_MANIFEST = `{
  "version": 1,
  "isRoot": true,
  "tools": {
    "dotnet-stryker": {
      "version": "5.0.0",
      "commands": [
        "dotnet-stryker"
      ],
      "rollForward": false
    },
    "dotnet-reportgenerator-globaltool": {
      "version": "5.5.11",
      "commands": [
        "reportgenerator"
      ],
      "rollForward": false
    }
  }
}`;

const EDITORCONFIG_DOTNET = `# The shared .editorconfig from /quality-gates:init. Where a rule conflicts with this repo's
# standards, change it here with a comment that says why.
root = true

[*]
charset = utf-8
indent_style = space
insert_final_newline = true
trim_trailing_whitespace = true

[*.md]
trim_trailing_whitespace = false

[*.{json,yml,yaml}]
indent_size = 2

[*.cs]
indent_size = 4
# The .NET build runs the analyzers at latest-recommended with warnings as errors. Disable a rule
# that conflicts with this repo's standards here, with a comment, for example:
# dotnet_diagnostic.CA2007.severity = none  # this repo does not use ConfigureAwait
`;

const TEMPO_CONFIG = `{
  "stacks": {
    "dotnet": {
      "paths": [
        "connector"
      ],
      "solution": "connector/TempoConnector.slnx"
    },
    "python": {
      "paths": [
        "main.py",
        "tempo"
      ]
    }
  }
}
`;

/** A repo shaped like tempo: a .NET solution under connector/, Python beside it, .claude/ ignored. */
function tempoRepo() {
  const repo = makeRepo('qg-init-');
  repo.write('.gitignore', '.env\r\n\r\n# Claude Code\r\n.claude/\r\nsettings.local.json\r\n');
  repo.write('connector/.gitignore', 'bin/\nobj/\n.metrics/\n');
  repo.write('connector/TempoConnector.slnx', '<Solution />\n');
  repo.write('connector/dotnet-tools.json', TEMPO_MANIFEST);
  repo.write('connector/src/Core/Core.csproj', '<Project Sdk="Microsoft.NET.Sdk" />\n');
  repo.write('main.py', 'print(1)\n');
  repo.write('tempo/app.py', 'print(2)\n');
  repo.write('requirements.txt', 'requests\n');
  repo.commitAll('base');
  repo.write('.claude/settings.local.json', '{}\n');
  return repo;
}

/** An OSV report with a critical and a medium advisory in one lock file of `root`. @param {string} root */
const osvFindings = (root) => ({
  results: [
    {
      source: { path: join(root, 'connector', 'src', 'Core', 'packages.lock.json'), type: 'lockfile' },
      packages: [
        {
          package: { name: 'Foo', version: '1.0.0', ecosystem: 'NuGet' },
          groups: [{ ids: ['GHSA-aaaa-bbbb-cccc', 'CVE-2026-1'], aliases: ['GHSA-aaaa-bbbb-cccc', 'CVE-2026-1'], max_severity: '9.8' }],
          vulnerabilities: [{ id: 'GHSA-aaaa-bbbb-cccc' }, { id: 'CVE-2026-1' }],
        },
        {
          package: { name: 'Bar', version: '2.0.0', ecosystem: 'NuGet' },
          groups: [{ ids: ['GHSA-dddd-eeee-ffff'], aliases: ['GHSA-dddd-eeee-ffff'], max_severity: '5.3' }],
          vulnerabilities: [{ id: 'GHSA-dddd-eeee-ffff' }],
        },
      ],
    },
  ],
});

/** A fake osv-scanner that logs its arguments next to itself, then behaves as `body`. @param {string} body */
const loggingOsv = (body) => `fs.appendFileSync(path.join(path.dirname(process.argv[1]), 'osv.calls'), JSON.stringify(args) + '\\n');\n${body}`;

/**
 * Run init on a repo with a PATH of fake tools, collecting its output.
 * @param {{ root: string }} repo @param {string} bin @param {string} [apply]
 */
async function runInit(repo, bin, apply) {
  /** @type {string[]} */
  const out = [];
  const code = await init({ repoRoot: repo.root, apply, env: pathOnly(bin), now: () => NOW, log: (line) => out.push(line) });
  return { code, out };
}

/** This process's environment with PATH set to `bin` alone. @param {string} bin */
const pathOnly = (bin) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH')), PATH: bin });

/** The preview lines of a new file. @param {string} path @param {string} content */
const created = (path, content) => {
  const lines = content.split('\n').slice(0, -1);
  return ['--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)];
};

/** The global-tools section when only osv-scanner is on PATH. */
const ONLY_OSV = [
  'global tools',
  `  gitleaks     missing: install ${PINNED.gitleaks.install}`,
  '  osv-scanner  on PATH',
  `  semgrep      missing: install ${PINNED.semgrep.install}`,
  `  cs           missing: install ${PINNED.cs.install}`,
];

/** @param {string} root @param {string} path */
const read = (root, path) => readFileSync(join(root, path), 'utf8');

describe('init on a repo shaped like tempo', () => {
  test('the preview shows the stacks, every change as a diff, the tools and the OSV adoption, and writes nothing', async () => {
    const repo = tempoRepo();
    const bin = pathTools({ 'osv-scanner': loggingOsv(osvTool({ report: osvFindings(repo.root), code: 1 })) });

    const { code, out } = await runInit(repo, bin);

    expect(out).toEqual([
      `quality-gates init in ${repo.root} (preview: nothing is written)`,
      '',
      'stacks (detected)',
      '  dotnet      connector (solution connector/TempoConnector.slnx)',
      '  python      main.py, tempo: not gated (no recipe)',
      '',
      'changes',
      "  create  .claude/quality-gates.json: the gates' config, for the stacks above",
      '  modify  .gitignore: un-ignore the committed .claude files; ignore .metrics/',
      '  create  .editorconfig: the shared .editorconfig',
      '',
      ...created('.claude/quality-gates.json', TEMPO_CONFIG),
      '',
      '--- a/.gitignore',
      '+++ b/.gitignore',
      '@@ -1,5 +1,13 @@',
      ' .env',
      ' ',
      ' # Claude Code',
      '-.claude/',
      '+.claude/*',
      '+!.claude/settings.json',
      '+!.claude/quality-gates.json',
      '+!.claude/hooks/',
      '+.claude/hooks/*',
      '+!.claude/hooks/quality-gates-guard.mjs',
      ' settings.local.json',
      '+',
      '+# quality-gates reports',
      '+.metrics/',
      '',
      ...created('.editorconfig', EDITORCONFIG_DOTNET),
      '',
      ...ONLY_OSV,
      '',
      'OSV adoption (proposed): nothing is added to osv-scanner.toml',
      '  scanned . with no exceptions on 2026-11-23',
      '  needs a decision: fix it, or record a mitigation in osv-scanner.toml',
      '    GHSA-aaaa-bbbb-cccc/CVE-2026-1  NuGet Foo 1.0.0  critical (9.8)  connector/src/Core/packages.lock.json',
      '  other advisories',
      '    GHSA-dddd-eeee-ffff  NuGet Bar 2.0.0  medium (5.3)  connector/src/Core/packages.lock.json',
      '  an approved exception expires by 2027-02-21 (90 days at most), written as:',
      '    [[IgnoredVulns]]',
      '    # package: <package>',
      '    id = "<advisory id>"',
      '    reason = "<why it is safe until then>"',
      '    effectiveUntil = 2027-02-21',
      '',
      matching(/^To write these changes, run: \/quality-gates:init --apply [0-9a-f]{12}$/),
    ]);
    expect(code).toBe(0);
    expect(repo.git('status', '--porcelain', '--ignored')).toBe('!! .claude/');
    const calls = read(bin, 'osv.calls').trim().split('\n').map((l) => parseJson(l));
    expect(calls).toEqual([['scan', 'source', '-r', '.', '--config', matching(/empty-osv-scanner\.toml$/), '--format', 'json', '--output-file', matching(/osv-adoption\.json$/)]]);
  });

  test('--apply with the preview id writes the changes and the adoption report; a second run proposes nothing', async () => {
    const repo = tempoRepo();
    const bin = pathTools({ 'osv-scanner': osvTool({ report: osvFindings(repo.root), code: 1 }) });
    const id = (await runInit(repo, bin)).out.at(-1)?.split(' ').at(-1);

    const { code, out } = await runInit(repo, bin, id);

    expect(out).toEqual([
      `quality-gates init in ${repo.root}`,
      'wrote .claude/quality-gates.json',
      'wrote .gitignore',
      'wrote .editorconfig',
      'wrote .metrics/quality-gates/osv-adoption.txt',
    ]);
    expect(code).toBe(0);
    expect(read(repo.root, '.claude/quality-gates.json')).toBe(TEMPO_CONFIG);
    expect(validate(parseJson(TEMPO_CONFIG), SCHEMA)).toEqual([]);
    expect(read(repo.root, '.gitignore')).toBe(
      '.env\r\n\r\n# Claude Code\r\n.claude/*\r\n!.claude/settings.json\r\n!.claude/quality-gates.json\r\n!.claude/hooks/\r\n.claude/hooks/*\r\n!.claude/hooks/quality-gates-guard.mjs\r\nsettings.local.json\r\n\r\n# quality-gates reports\r\n.metrics/\r\n',
    );
    expect(read(repo.root, '.editorconfig')).toBe(EDITORCONFIG_DOTNET);
    expect(read(repo.root, 'connector/dotnet-tools.json')).toBe(TEMPO_MANIFEST);
    expect(read(repo.root, '.metrics/quality-gates/osv-adoption.txt')).toBe(
      [
        'OSV adoption (proposed): nothing is added to osv-scanner.toml',
        'scanned . with no exceptions on 2026-11-23',
        'needs a decision: fix it, or record a mitigation in osv-scanner.toml',
        '  GHSA-aaaa-bbbb-cccc/CVE-2026-1  NuGet Foo 1.0.0  critical (9.8)  connector/src/Core/packages.lock.json',
        'other advisories',
        '  GHSA-dddd-eeee-ffff  NuGet Bar 2.0.0  medium (5.3)  connector/src/Core/packages.lock.json',
        'an approved exception expires by 2027-02-21 (90 days at most), written as:',
        '  [[IgnoredVulns]]',
        '  # package: <package>',
        '  id = "<advisory id>"',
        '  reason = "<why it is safe until then>"',
        '  effectiveUntil = 2027-02-21',
        '',
      ].join('\n'),
    );
    // The committed .claude files are no longer ignored; the local settings and the reports are.
    expect(repo.git('status', '--porcelain', '--ignored', '--untracked-files=all').split('\n')).toEqual([
      'M .gitignore', // repo.git trims the output, so the first line loses its leading space
      '?? .claude/quality-gates.json',
      '?? .editorconfig',
      '!! .claude/settings.local.json',
      '!! .metrics/quality-gates/osv-adoption.txt',
    ]);

    const second = await runInit(repo, bin);
    expect(second.out.slice(0, 8)).toEqual([
      `quality-gates init in ${repo.root} (preview: nothing is written)`,
      '',
      'stacks (from .claude/quality-gates.json)',
      '  dotnet      connector (solution connector/TempoConnector.slnx)',
      '  python      main.py, tempo: not gated (no recipe)',
      '',
      'changes',
      '  none: this repo is set up for the gates',
    ]);
    expect(second.out.at(-1)).toBe('    effectiveUntil = 2027-02-21');
    expect(existsSync(join(repo.root, '.claude', 'settings.json'))).toBe(false);
  });
});
