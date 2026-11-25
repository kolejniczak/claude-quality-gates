import { underPath } from './glob.mjs';

// What a file in a stack is: source, test, dependency, config or other. Mutation uses it to pick
// files and to decide when to widen; TS CRAP uses the TypeScript source and test rules.

/** @typedef {'dotnet' | 'typescript'} Stack */

/** The stacks with a recipe. */
export const STACKS = /** @type {const} */ (['dotnet', 'typescript']);
/** @typedef {'test' | 'dependency' | 'config' | 'source' | 'other'} FileKind */

const RULES = {
  dotnet: {
    test: [/(^|\/)[^/]*\.Tests?\//i, /(^|\/)tests?\//i],
    dependency: [/\.(cs|fs|vb)proj$/i, /(^|\/)Directory\.Packages\.props$/i, /(^|\/)packages\.lock\.json$/i, /(^|\/)global\.json$/i, /(^|\/)dotnet-tools\.json$/i, /(^|\/)nuget\.config$/i],
    config: [/(^|\/)\.editorconfig$/, /(^|\/)stryker-config[^/]*\.json$/i, /\.slnx?$/i, /\.(props|targets)$/i, /\.runsettings$/i],
    source: [/\.cs$/i],
    notSource: [/(^|\/)(bin|obj)\//i, /\.g\.cs$/i, /\.g\.i\.cs$/i, /\.Designer\.cs$/i, /\.generated\.cs$/i],
  },
  typescript: {
    test: [/\.(test|spec)\.[cm]?[jt]sx?$/, /(^|\/)(test|tests|__tests__|__mocks__)\//, /(^|\/)setupTests\.[cm]?[jt]sx?$/],
    dependency: [/(^|\/)package\.json$/, /(^|\/)package-lock\.json$/, /(^|\/)\.npmrc$/],
    config: [/(^|\/)tsconfig[^/]*\.json$/, /(^|\/)[^/]*\.config\.[cm]?[jt]s$/, /(^|\/)\.babelrc$/],
    source: [/\.[cm]?[jt]sx?$/],
    notSource: [/\.d\.[cm]?ts$/, /(^|\/)(node_modules|dist|coverage)\//, /^\.claude\/hooks\/quality-gates-guard\.mjs$/],
  },
};

/**
 * Whether a file is a source file of one of the given stacks, inside that stack's paths.
 * @param {import('./config.mjs').Config} config
 * @param {Stack[]} stacks
 * @param {string} file repo-relative, forward slashes
 */
export function isStackSource(config, stacks, file) {
  return stacks.some((s) => config.stacks[s]?.paths.some((p) => underPath(p, file)) && fileKind(s, file) === 'source');
}

/**
 * @param {Stack} stack
 * @param {string} file repo-relative, forward slashes
 * @returns {FileKind}
 */
export function fileKind(stack, file) {
  const r = RULES[stack];
  const any = (/** @type {RegExp[]} */ res) => res.some((re) => re.test(file));
  const isDependencyOrConfig = () => any(r.dependency) || any(r.config);
  // Build output, generated code, installed packages or the guard init installs (a build of the
  // plugin's guard); a dependency or config file there keeps its kind.
  const isGenerated = () => any(r.notSource) && !isDependencyOrConfig();
  if (isGenerated()) return 'other';
  if (any(r.test)) return 'test';
  if (any(r.dependency)) return 'dependency';
  if (any(r.config)) return 'config';
  if (any(r.source)) return 'source';
  return 'other';
}
