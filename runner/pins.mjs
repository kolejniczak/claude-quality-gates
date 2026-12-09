// Every tool version the plugin pins, and how to install each tool the checks run. The runner
// and init read them from here; doctor reports against them. Nothing here installs anything.

/**
 * Global tools the plugin pins, with how to install the pinned version.
 */
export const PINNED = /** @type {const} */ ({
  gitleaks: {
    version: '8.30.1',
    versionArgs: ['version'],
    install: 'go install github.com/zricethezav/gitleaks/v8@v8.30.1  (or the v8.30.1 release binary: https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1)',
  },
  'osv-scanner': {
    version: '2.7.1',
    versionArgs: ['--version'],
    install: 'go install github.com/google/osv-scanner/v2/cmd/osv-scanner@v2.7.1  (or the v2.7.1 release binary: https://github.com/google/osv-scanner/releases/tag/v2.7.1)',
  },
  cs: {
    version: '1.0.58',
    versionArgs: ['version'],
    install: 'the CodeScene CLI 1.0.58: PowerShell install-cs-tool.ps1 1.0.58 from https://downloads.codescene.io/enterprise/cli/install-cs-tool.ps1 (https://codescene.io/docs/cli/index.html)',
  },
  semgrep: {
    version: '1.185.0',
    versionArgs: ['--version'],
    install: 'pipx install semgrep==1.185.0 (Windows: Python 3.10+, and set PYTHONUTF8=1); Docker image semgrep/semgrep:1.185.0 as a fallback',
  },
  jscpd: { version: '5.4.2', versionArgs: ['--version'], install: 'Node with npx and network access (the runner starts npx --yes jscpd@5.4.2)' },
});

/** @typedef {keyof typeof PINNED} PinnedName */

/** The command npx runs jscpd with when no jscpd is configured or on PATH. */
export const JSCPD_NPX = ['npx', '--yes', `jscpd@${PINNED.jscpd.version}`];

/** The .NET local tools the gates run, at the versions the plugin pins, and their commands. */
export const DOTNET_TOOLS = /** @type {const} */ ([
  { name: 'dotnet-stryker', version: '5.0.0', command: 'dotnet-stryker' },
  { name: 'dotnet-reportgenerator-globaltool', version: '5.5.11', command: 'reportgenerator' },
]);

/** Stryker.NET, as the tool manifest pins it. */
export const DOTNET_STRYKER = DOTNET_TOOLS[0];

/** How to add Stryker.NET to the repo's tool manifest. */
export const DOTNET_STRYKER_INSTALL = `dotnet tool install ${DOTNET_STRYKER.name} --version ${DOTNET_STRYKER.version} (pins it in the repo's tool manifest), then dotnet tool restore`;

/** The .NET SDK: the repo's global.json pins it, not the plugin. */
export const DOTNET_SDK_INSTALL = 'the .NET SDK pinned by global.json: https://dotnet.microsoft.com/download';

/** git: any version. */
export const GIT_INSTALL = 'git from https://git-scm.com/downloads';

/** Node: the version the plugin's package.json `engines` asks for. @param {string} range */
export const nodeInstall = (range) => `Node ${range} from https://nodejs.org`;

/**
 * How to add an npm package to a package's lock file.
 * @param {string} name @param {string} where the package folder, repo-relative
 */
export const npmAdd = (name, where) => `add it to ${where} (npm install --save-dev ${name}) and commit the lock file`;

/** How to install what a package's lock file pins. */
export const NPM_RESTORE = 'npm ci';
