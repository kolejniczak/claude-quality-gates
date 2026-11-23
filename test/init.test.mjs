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

const EDITORCONFIG_MIXED = `${EDITORCONFIG_DOTNET}
[*.{ts,tsx,js,jsx,mjs,cjs}]
indent_size = 2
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

const OLD_MANIFEST = `{
  "version": 1,
  "isRoot": true,
  "tools": {
    "csharpier": {
      "version": "0.30.0",
      "commands": [
        "dotnet-csharpier"
      ]
    },
    "dotnet-stryker": {
      "version": "4.8.0",
      "commands": [
        "dotnet-stryker"
      ],
      "rollForward": false
    }
  }
}
`;

/** A repo with a .NET solution under api/, two locked Node packages, and one without a lock file. */
function mixedRepo() {
  const repo = makeRepo('qg-init-');
  repo.write('.gitignore', 'node_modules/\n');
  repo.write('api/Api.sln', '\n');
  repo.write('.config/dotnet-tools.json', OLD_MANIFEST);
  repo.write('web/package.json', '{\n\t"name": "web",\n\t"private": true,\n\t"devDependencies": {\n\t\t"vitest": "5.1.0"\n\t}\n}\n');
  repo.write('web/package-lock.json', '{}\n');
  repo.write('site/package.json', '{"name":"site","dependencies":{"jscpd":"4.0.0"}}');
  repo.write('site/package-lock.json', '{}\n');
  repo.write('tools/package.json', '{}\n');
  repo.commitAll('base');
  return repo;
}

const MIXED_CONFIG = `{
  "stacks": {
    "dotnet": {
      "paths": [
        "api"
      ],
      "solution": "api/Api.sln"
    },
    "typescript": {
      "paths": [
        "site",
        "web"
      ]
    }
  }
}
`;

/** Every global tool on PATH, osv-scanner finding nothing. */
const allTools = () => pathTools({ 'osv-scanner': osvTool(), gitleaks: '', semgrep: '', cs: '' });

describe('init on a repo with TypeScript packages and an old tool manifest', () => {
  test('the preview pins the tools where they are, and notes the package without a lock file', async () => {
    const repo = mixedRepo();

    const { out } = await runInit(repo, allTools());

    expect(out).toEqual([
      `quality-gates init in ${repo.root} (preview: nothing is written)`,
      '',
      'stacks (detected)',
      '  dotnet      api (solution api/Api.sln)',
      '  typescript  site, web',
      '',
      'changes',
      "  create  .claude/quality-gates.json: the gates' config, for the stacks above",
      '  modify  .gitignore: ignore .metrics/',
      '  create  .editorconfig: the shared .editorconfig',
      '  modify  .config/dotnet-tools.json: pin dotnet-stryker 5.0.0, dotnet-reportgenerator-globaltool 5.5.11; then run dotnet tool restore',
      '  modify  site/package.json: pin jscpd 5.4.2; then run npm install in site',
      '  modify  web/package.json: pin jscpd 5.4.2; then run npm install in web',
      '',
      ...created('.claude/quality-gates.json', MIXED_CONFIG),
      '',
      '--- a/.gitignore',
      '+++ b/.gitignore',
      '@@ -1,1 +1,4 @@',
      ' node_modules/',
      '+',
      '+# quality-gates reports',
      '+.metrics/',
      '',
      ...created('.editorconfig', EDITORCONFIG_MIXED),
      '',
      '--- a/.config/dotnet-tools.json',
      '+++ b/.config/dotnet-tools.json',
      '@@ -9,11 +9,18 @@',
      '       ]',
      '     },',
      '     "dotnet-stryker": {',
      '-      "version": "4.8.0",',
      '+      "version": "5.0.0",',
      '       "commands": [',
      '         "dotnet-stryker"',
      '       ],',
      '       "rollForward": false',
      '+    },',
      '+    "dotnet-reportgenerator-globaltool": {',
      '+      "version": "5.5.11",',
      '+      "commands": [',
      '+        "reportgenerator"',
      '+      ],',
      '+      "rollForward": false',
      '     }',
      '   }',
      ' }',
      '',
      '--- a/site/package.json',
      '+++ b/site/package.json',
      '@@ -1,1 +1,6 @@',
      '-{"name":"site","dependencies":{"jscpd":"4.0.0"}}',
      '\\ No newline at end of file',
      '+{',
      '+  "name": "site",',
      '+  "dependencies": {',
      '+    "jscpd": "5.4.2"',
      '+  }',
      '+}',
      '\\ No newline at end of file',
      '',
      '--- a/web/package.json',
      '+++ b/web/package.json',
      '@@ -2,6 +2,7 @@',
      ' \t"name": "web",',
      ' \t"private": true,',
      ' \t"devDependencies": {',
      '-\t\t"vitest": "5.1.0"',
      '+\t\t"vitest": "5.1.0",',
      '+\t\t"jscpd": "5.4.2"',
      ' \t}',
      ' }',
      '',
      'notes',
      '  tools has a package.json but no package-lock.json: not a TypeScript stack',
      '',
      'global tools',
      '  gitleaks     on PATH',
      '  osv-scanner  on PATH',
      '  semgrep      on PATH',
      '  cs           on PATH',
      '',
      'OSV adoption (proposed): nothing is added to osv-scanner.toml',
      '  scanned . with no exceptions on 2026-11-23',
      '  no known advisories',
      '',
      matching(/^To write these changes, run: \/quality-gates:init --apply [0-9a-f]{12}$/),
    ]);
  });

  test('--apply writes every pin; a second run proposes nothing', async () => {
    const repo = mixedRepo();
    const bin = allTools();
    const id = (await runInit(repo, bin)).out.at(-1)?.split(' ').at(-1);

    expect((await runInit(repo, bin, id)).out.slice(1)).toEqual([
      'wrote .claude/quality-gates.json',
      'wrote .gitignore',
      'wrote .editorconfig',
      'wrote .config/dotnet-tools.json',
      'wrote site/package.json',
      'wrote web/package.json',
      'wrote .metrics/quality-gates/osv-adoption.txt',
    ]);
    expect(read(repo.root, '.claude/quality-gates.json')).toBe(MIXED_CONFIG);
    expect(validate(parseJson(MIXED_CONFIG), SCHEMA)).toEqual([]);
    expect(read(repo.root, '.gitignore')).toBe('node_modules/\n\n# quality-gates reports\n.metrics/\n');
    expect(read(repo.root, '.editorconfig')).toBe(EDITORCONFIG_MIXED);
    expect(read(repo.root, '.config/dotnet-tools.json')).toBe(
      OLD_MANIFEST.replace('4.8.0', '5.0.0').replace(
        '      "rollForward": false\n    }\n',
        '      "rollForward": false\n    },\n    "dotnet-reportgenerator-globaltool": {\n      "version": "5.5.11",\n      "commands": [\n        "reportgenerator"\n      ],\n      "rollForward": false\n    }\n',
      ),
    );
    expect(read(repo.root, 'site/package.json')).toBe('{\n  "name": "site",\n  "dependencies": {\n    "jscpd": "5.4.2"\n  }\n}');
    expect(read(repo.root, 'web/package.json')).toBe('{\n\t"name": "web",\n\t"private": true,\n\t"devDependencies": {\n\t\t"vitest": "5.1.0",\n\t\t"jscpd": "5.4.2"\n\t}\n}\n');
    expect(read(repo.root, '.metrics/quality-gates/osv-adoption.txt')).toBe(
      'OSV adoption (proposed): nothing is added to osv-scanner.toml\nscanned . with no exceptions on 2026-11-23\nno known advisories\n',
    );

    expect((await runInit(repo, bin)).out).toEqual([
      `quality-gates init in ${repo.root} (preview: nothing is written)`,
      '',
      'stacks (from .claude/quality-gates.json)',
      '  dotnet      api (solution api/Api.sln)',
      '  typescript  site, web',
      '',
      'changes',
      '  none: this repo is set up for the gates',
      '',
      'notes',
      '  tools has a package.json but no package-lock.json: not a TypeScript stack',
      '',
      'global tools',
      '  gitleaks     on PATH',
      '  osv-scanner  on PATH',
      '  semgrep      on PATH',
      '  cs           on PATH',
      '',
      'OSV adoption (proposed): nothing is added to osv-scanner.toml',
      '  scanned . with no exceptions on 2026-11-23',
      '  no known advisories',
    ]);
  });
});

/** The lines of one section of init's output: its title line up to the next blank line. @param {string[]} out @param {string} title */
function section(out, title) {
  const start = out.indexOf(title);
  if (start < 0) throw new Error(`no ${title} section in:\n${out.join('\n')}`);
  const end = out.indexOf('', start);
  return out.slice(start, end < 0 ? undefined : end);
}

/** Preview, then apply the preview's id; the apply's output. @param {{ root: string }} repo @param {string} bin */
async function previewAndApply(repo, bin) {
  const id = (await runInit(repo, bin)).out.at(-1)?.split(' ').at(-1);
  return runInit(repo, bin, id);
}

/** A repo with one root solution and the given files. @param {Record<string, string>} files */
function solutionRepo(files) {
  const repo = makeRepo('qg-init-');
  repo.write('App.slnx', '<Solution />\n');
  for (const [path, content] of Object.entries(files)) repo.write(path, content);
  repo.commitAll('base');
  return repo;
}

describe('init where the repo has some of it already', () => {
  test('without a tool manifest, it creates one in the solution folder', async () => {
    const repo = solutionRepo({ 'api/Api.slnx': '<Solution />\n' });
    await previewAndApply(repo, allTools());
    expect(read(repo.root, '.config/dotnet-tools.json')).toBe(
      '{\n  "version": 1,\n  "isRoot": true,\n  "tools": {\n    "dotnet-stryker": {\n      "version": "5.0.0",\n      "commands": [\n        "dotnet-stryker"\n      ],\n      "rollForward": false\n    },\n    "dotnet-reportgenerator-globaltool": {\n      "version": "5.5.11",\n      "commands": [\n        "reportgenerator"\n      ],\n      "rollForward": false\n    }\n  }\n}\n',
    );
  });

  test('a second solution is named in the notes', async () => {
    const repo = solutionRepo({ 'api/Api.slnx': '<Solution />\n' });
    expect(section((await runInit(repo, allTools())).out, 'notes')).toEqual(['notes', '  several .NET solutions: init uses App.slnx, not api/Api.slnx']);
  });

  test('an existing .editorconfig is kept, and each setting that differs from the shared one is a note', async () => {
    const repo = solutionRepo({ '.editorconfig': 'root = true\r\n\r\n[*]\r\nindent_style = Tab\r\ncharset = utf-8\r\n# a comment = no setting\r\n[*.cs]\r\nindent_size = 4\r\n' });
    const { out } = await runInit(repo, allTools());
    expect(section(out, 'changes')).toEqual([
      'changes',
      "  create  .claude/quality-gates.json: the gates' config, for the stacks above",
      '  create  .gitignore: ignore .metrics/',
      '  create  .config/dotnet-tools.json: pin dotnet-stryker 5.0.0, dotnet-reportgenerator-globaltool 5.5.11; then run dotnet tool restore',
    ]);
    expect(section(out, 'notes')).toEqual([
      'notes',
      '  .editorconfig is kept; it differs from the shared one at [*] indent_style: tab (shared: space)',
      '  .editorconfig is kept; it differs from the shared one at [*] insert_final_newline: missing (shared: true)',
      '  .editorconfig is kept; it differs from the shared one at [*] trim_trailing_whitespace: missing (shared: true)',
      '  .editorconfig is kept; it differs from the shared one at [*.md] trim_trailing_whitespace: missing (shared: false)',
      '  .editorconfig is kept; it differs from the shared one at [*.{json,yml,yaml}] indent_size: missing (shared: 2)',
    ]);
  });

  test('a .claude/* rule gets the un-ignore lines it lacks, after it', async () => {
    const gitignore = 'node_modules/\n.metrics/\n.claude/*\n!.claude/quality-gates.json\n!.claude/skills/\n';
    const repo = solutionRepo({ '.gitignore': gitignore, '.editorconfig': EDITORCONFIG_DOTNET, '.config/dotnet-tools.json': TEMPO_MANIFEST });
    const { out } = await previewAndApply(repo, allTools());
    expect(out.slice(1)).toEqual(['wrote .claude/quality-gates.json', 'wrote .gitignore', 'wrote .metrics/quality-gates/osv-adoption.txt']);
    expect(read(repo.root, '.gitignore')).toBe(
      'node_modules/\n.metrics/\n.claude/*\n!.claude/settings.json\n!.claude/hooks/\n.claude/hooks/*\n!.claude/hooks/quality-gates-guard.mjs\n!.claude/quality-gates.json\n!.claude/skills/\n',
    );
    repo.write('.claude/settings.json', '{}\n');
    repo.write('.claude/hooks/quality-gates-guard.mjs', '\n');
    repo.write('.claude/hooks/other.mjs', '\n');
    repo.write('.claude/settings.local.json', '{}\n');
    expect(repo.git('status', '--porcelain', '--ignored', '--untracked-files=all').split('\n')).toEqual([
      'M .gitignore', // repo.git trims the output, so the first line loses its leading space
      '?? .claude/hooks/quality-gates-guard.mjs',
      '?? .claude/quality-gates.json',
      '?? .claude/settings.json',
      '!! .claude/hooks/other.mjs',
      '!! .claude/settings.local.json',
      '!! .metrics/quality-gates/osv-adoption.txt',
    ]);
  });

  test('a rule other than one for all of .claude/ is left alone, with a note per file it ignores', async () => {
    const repo = solutionRepo({ '.gitignore': '*.json\n.metrics/\n', '.editorconfig': EDITORCONFIG_DOTNET, '.config/dotnet-tools.json': TEMPO_MANIFEST });
    const { out } = await runInit(repo, allTools());
    expect(section(out, 'changes')).toEqual(['changes', "  create  .claude/quality-gates.json: the gates' config, for the stacks above"]);
    expect(section(out, 'notes')).toEqual([
      'notes',
      '  .claude/settings.json is ignored by .gitignore:1 (*.json): init cannot un-ignore it; change that rule by hand',
      '  .claude/quality-gates.json is ignored by .gitignore:1 (*.json): init cannot un-ignore it; change that rule by hand',
    ]);
  });

  test('un-ignore lines in the wrong order are a note, not a change', async () => {
    const gitignore = '!.claude/settings.json\n!.claude/quality-gates.json\n!.claude/hooks/\n.claude/hooks/*\n!.claude/hooks/quality-gates-guard.mjs\n.claude/*\n.metrics/\n';
    const repo = solutionRepo({ '.gitignore': gitignore, '.editorconfig': EDITORCONFIG_DOTNET, '.config/dotnet-tools.json': TEMPO_MANIFEST });
    const { out } = await runInit(repo, allTools());
    expect(section(out, 'changes')).toEqual(['changes', "  create  .claude/quality-gates.json: the gates' config, for the stacks above"]);
    expect(section(out, 'notes')).toEqual([
      'notes',
      '  .claude/settings.json is ignored by .gitignore:6 (.claude/*) although the un-ignore lines are there: put them after it',
      '  .claude/quality-gates.json is ignored by .gitignore:6 (.claude/*) although the un-ignore lines are there: put them after it',
      '  .claude/hooks/quality-gates-guard.mjs is ignored by .gitignore:6 (.claude/*) although the un-ignore lines are there: put them after it',
    ]);
  });
});

/** An OSV report of one package with the given groups. @param {{ ids: string[], max_severity?: string }[]} groups */
const onePackage = (groups) => ({
  results: [{ source: { path: 'packages.lock.json' }, packages: [{ package: { name: 'Foo', version: '1.0.0', ecosystem: 'NuGet' }, groups }] }],
});

/** A set-up .NET repo, so only the OSV section varies. @param {Record<string, string>} [files] */
const setUpRepo = (files = {}) =>
  solutionRepo({ '.gitignore': '.metrics/\n', '.editorconfig': EDITORCONFIG_DOTNET, '.config/dotnet-tools.json': TEMPO_MANIFEST, ...files });

const OSV_TITLE = 'OSV adoption (proposed): nothing is added to osv-scanner.toml';

describe('the OSV adoption inventory', () => {
  /** @type {{ name: string, tools: Record<string, string>, section: string[] }[]} */
  const cases = [
    {
      name: 'osv-scanner missing: not run, with its install command',
      tools: { gitleaks: '' },
      section: [OSV_TITLE, `  not run: osv-scanner is not installed (not found on PATH). Install: ${PINNED['osv-scanner'].install}`],
    },
    {
      name: 'no packages: the lock files to commit',
      tools: { 'osv-scanner': osvTool({ code: 128 }) },
      section: [OSV_TITLE, '  osv-scanner found no packages under .: commit lock files so it can see them'],
    },
    {
      name: 'an exit code of its own: ERROR with its stderr',
      tools: { 'osv-scanner': osvTool({ code: 2, stderr: 'boom\n' }) },
      section: [OSV_TITLE, '  ERROR: osv-scanner exited 2: boom'],
    },
    {
      name: 'a report that is not JSON: ERROR',
      tools: { 'osv-scanner': osvTool({ text: 'not json' }) },
      section: [OSV_TITLE, `  ERROR: Unexpected token 'o', "not json" is not valid JSON`],
    },
    {
      name: 'a report of the wrong shape: ERROR',
      tools: { 'osv-scanner': osvTool({ text: '{"results":7}' }) },
      section: [OSV_TITLE, '  ERROR: /results: must be array in 7'],
    },
    {
      name: 'high and unrated advisories need a decision; low ones are listed',
      tools: {
        'osv-scanner': osvTool({
          code: 1,
          report: onePackage([
            { ids: ['GHSA-1'], max_severity: '7.5' },
            { ids: ['GHSA-2'], max_severity: '' },
            { ids: ['GHSA-3'] },
            { ids: ['GHSA-4'], max_severity: '2.0' },
            { ids: ['GHSA-5'], max_severity: '0' },
          ]),
        }),
      },
      section: [
        OSV_TITLE,
        '  scanned . with no exceptions on 2026-11-23',
        '  needs a decision: fix it, or record a mitigation in osv-scanner.toml',
        '    GHSA-1  NuGet Foo 1.0.0  high (7.5)  packages.lock.json',
        '    GHSA-2  NuGet Foo 1.0.0  unknown severity  packages.lock.json',
        '    GHSA-3  NuGet Foo 1.0.0  unknown severity  packages.lock.json',
        '  other advisories',
        '    GHSA-4  NuGet Foo 1.0.0  low (2.0)  packages.lock.json',
        '    GHSA-5  NuGet Foo 1.0.0  low (0)  packages.lock.json',
        '  an approved exception expires by 2027-02-21 (90 days at most), written as:',
        '    [[IgnoredVulns]]',
        '    # package: <package>',
        '    id = "<advisory id>"',
        '    reason = "<why it is safe until then>"',
        '    effectiveUntil = 2027-02-21',
      ],
    },
  ];
  test.each(cases)('$name', async ({ tools, section: expected }) => {
    const repo = setUpRepo();
    expect(section((await runInit(repo, pathTools(tools))).out, OSV_TITLE)).toEqual(expected);
  });

  test("it scans the config's paths, and lists the advisories its osv-scanner.toml already excepts apart", async () => {
    const config = { stacks: { dotnet: { paths: ['.'], solution: 'App.slnx' } }, checks: { 'osv-scanner': { paths: ['api'], config: 'api/osv-scanner.toml' } } };
    const toml = '[[IgnoredVulns]]\n# package: Foo\nid = "CVE-9"\nreason = "not reachable"\neffectiveUntil = 2027-01-31\n';
    const repo = setUpRepo({ '.claude/quality-gates.json': JSON.stringify(config), 'api/osv-scanner.toml': toml });
    const report = onePackage([{ ids: ['GHSA-9', 'CVE-9'], max_severity: '9.1' }]);
    const bin = pathTools({ 'osv-scanner': loggingOsv(osvTool({ code: 1, report })) });

    const { out } = await runInit(repo, bin);

    expect(section(out, OSV_TITLE)).toEqual([
      OSV_TITLE,
      '  scanned api with no exceptions on 2026-11-23',
      '  already in api/osv-scanner.toml',
      '    GHSA-9/CVE-9  NuGet Foo 1.0.0  critical (9.1)  packages.lock.json  until 2027-01-31',
    ]);
    expect(parseJson(read(bin, 'osv.calls'))).toEqual([
      'scan', 'source', '-r', 'api', '--config', matching(/empty-osv-scanner\.toml$/), '--format', 'json', '--output-file', matching(/osv-adoption\.json$/),
    ]);
  });
});

describe('init refuses or holds back', () => {
  test('--apply with an id that is not the current plan writes nothing and shows the preview again', async () => {
    const repo = tempoRepo();
    const { code, out } = await runInit(repo, allTools(), '0123456789ab');
    expect(code).toBe(1);
    expect(out.slice(0, 3)).toEqual([
      '--apply 0123456789ab does not match the changes init plans now: nothing is written. Check this preview and apply its id.',
      '',
      `quality-gates init in ${repo.root} (preview: nothing is written)`,
    ]);
    expect(out.at(-1)).toEqual(matching(/^To write these changes, run: \/quality-gates:init --apply [0-9a-f]{12}$/));
    expect(repo.git('status', '--porcelain', '--ignored')).toBe('!! .claude/');
  });

  test('a config that does not load is kept, and init works from the detected stacks', async () => {
    const repo = setUpRepo({ '.claude/quality-gates.json': '{"stacks":{}}\n' });
    const { out } = await runInit(repo, allTools());
    expect(out.slice(2, 12)).toEqual([
      'stacks (detected)',
      '  dotnet      . (solution App.slnx)',
      '',
      'changes',
      '  none: this repo is set up for the gates',
      '',
      'notes',
      '  .claude/quality-gates.json is kept, but it does not load, so init works from the detected stacks: .claude/quality-gates.json does not match the schema:\n  /stacks: needs at least 1 property',
      '',
      'global tools',
    ]);
    expect(read(repo.root, '.claude/quality-gates.json')).toBe('{"stacks":{}}\n');
  });

  test('with no stack, there is no config to write', async () => {
    const repo = makeRepo('qg-init-');
    repo.write('.gitignore', '.metrics/\n');
    repo.write('readme.md', 'hello\n');
    repo.commitAll('base');
    const { out } = await runInit(repo, allTools());
    expect(out.slice(2, 10)).toEqual(['stacks (detected)', '  none', '', 'changes', '  create  .editorconfig: the shared .editorconfig', '', '--- /dev/null', '+++ b/.editorconfig']);
    expect(section(out, 'notes')).toEqual(['notes', '  no stack detected: init writes no config']);
  });
});
