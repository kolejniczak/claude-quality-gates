import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validate } from './json-schema.mjs';
import { errorMessage } from './exec.mjs';
import { parseJson } from './json.mjs';

/** Where a repo keeps its config. */
export const CONFIG_PATH = '.claude/quality-gates.json';
const SCHEMA = parseJson(readFileSync(new URL('../schema/quality-gates.schema.json', import.meta.url), 'utf8'));

/**
 * @typedef {'commit' | 'push' | 'manual'} Mode
 * @typedef {{ enabled: boolean, required: boolean, runOn: Mode[], timeoutSeconds: number }} Policy
 * @typedef {{
 *   baseBranch?: string,
 *   outputDir: string,
 *   stacks: {
 *     dotnet?: { paths: string[], solution: string, excludeAssemblies: string[] },
 *     typescript?: { paths: string[] },
 *     python?: { paths: string[] },
 *   },
 *   criticalPaths: string[],
 *   checks: {
 *     'dotnet-tests': Policy,
 *     crap: Policy & { limit: number },
 *     jscpd: Policy & { paths: string[], format?: string, ignore: string[], minTokens?: number },
 *     gitleaks: Policy,
 *     'osv-scanner': Policy & { config: string, paths: string[] },
 *     tsc: Policy & { projects?: string[] },
 *     eslint: Policy,
 *     prettier: Policy,
 *     vitest: Policy,
 *     'ts-crap': Policy & { limit: number },
 *     'stryker-net': Policy,
 *     'stryker-js': Policy & { sandbox: 'package' | 'repo', vitestConfig?: string, concurrency?: number },
 *     codescene: Policy & { target: number, unscored: UnscoredWaiver[] },
 *     semgrep: Policy & { configs: string[] },
 *   },
 *   tools: Record<string, { command: string[] }>,
 * }} Config
 * @typedef {{ path: string, blob: string, reason: string }} UnscoredWaiver
 * @typedef {keyof Config['checks']} CheckName
 */

/**
 * The config as schema/quality-gates.schema.json admits it: what withDefaults completes.
 * @typedef {{ enabled?: boolean, required?: boolean, runOn?: Mode[], timeoutSeconds?: number }} RawPolicy
 * @typedef {{
 *   $schema?: string,
 *   baseBranch?: string,
 *   outputDir?: string,
 *   stacks: {
 *     dotnet?: { paths: string[], solution: string, excludeAssemblies?: string[] },
 *     typescript?: { paths: string[] },
 *     python?: { paths: string[] },
 *   },
 *   criticalPaths?: string[],
 *   checks?: {
 *     'dotnet-tests'?: RawPolicy,
 *     crap?: RawPolicy & { limit?: number },
 *     jscpd?: RawPolicy & { paths?: string[], format?: string, ignore?: string[], minTokens?: number },
 *     gitleaks?: RawPolicy,
 *     'osv-scanner'?: RawPolicy & { config?: string, paths?: string[] },
 *     tsc?: RawPolicy & { projects?: string[] },
 *     eslint?: RawPolicy,
 *     prettier?: RawPolicy,
 *     vitest?: RawPolicy,
 *     'ts-crap'?: RawPolicy & { limit?: number },
 *     'stryker-net'?: RawPolicy,
 *     'stryker-js'?: RawPolicy & { sandbox?: 'package' | 'repo', vitestConfig?: string, concurrency?: number },
 *     codescene?: RawPolicy & { target?: number, unscored?: UnscoredWaiver[] },
 *     semgrep?: RawPolicy & { configs?: string[] },
 *   },
 *   tools?: Record<string, { command: string[] }>,
 * }} RawConfig
 */

export class ConfigError extends Error {}

const ALL = /** @type {Mode[]} */ (['commit', 'push', 'manual']);
const PUSH = /** @type {Mode[]} */ (['push', 'manual']);

/**
 * Load, validate and complete `.claude/quality-gates.json`.
 * @param {string} repoRoot
 * @returns {{ config: Config, hash: string, path: string }}
 */
export function loadConfig(repoRoot) {
  const path = join(repoRoot, CONFIG_PATH);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new ConfigError(`No config at ${CONFIG_PATH} (${path}).`);
  }
  let raw;
  try {
    raw = parseJson(text);
  } catch (e) {
    throw new ConfigError(`${CONFIG_PATH} is not valid JSON: ${errorMessage(e)}`);
  }
  const problems = validate(raw, SCHEMA);
  if (problems.length > 0) {
    throw new ConfigError(`${CONFIG_PATH} does not match the schema:\n  ${problems.join('\n  ')}`);
  }
  // The schema check above is the validation: a config it passes has the RawConfig shape.
  const config = withDefaults(/** @type {RawConfig} */ (raw));
  return { config, hash: sha256(canonicalJson(config)), path };
}

/**
 * @param {RawConfig} raw schema-valid config
 * @returns {Config}
 */
export function withDefaults(raw) {
  /** @type {NonNullable<RawConfig['checks']>} */
  const checks = raw.checks ?? {};
  const dotnet = raw.stacks.dotnet && { excludeAssemblies: ['*.Tests'], ...raw.stacks.dotnet };
  /**
   * @template {RawPolicy} T
   * @param {Mode[]} runOn @param {number} timeoutSeconds @param {T} set
   */
  const policy = (runOn, timeoutSeconds, set) => ({ enabled: true, required: true, runOn, timeoutSeconds, ...set });
  return {
    ...(raw.baseBranch ? { baseBranch: raw.baseBranch } : {}),
    outputDir: raw.outputDir ?? '.metrics/quality-gates',
    stacks: {
      ...(dotnet ? { dotnet } : {}),
      ...(raw.stacks.typescript ? { typescript: raw.stacks.typescript } : {}),
      ...(raw.stacks.python ? { python: raw.stacks.python } : {}),
    },
    criticalPaths: raw.criticalPaths ?? ['**'],
    checks: {
      'dotnet-tests': policy(ALL, 1800, checks['dotnet-tests'] ?? {}),
      crap: policy(PUSH, 60, { limit: 10, ...checks.crap }),
      jscpd: policy(PUSH, 600, {
        paths: gatedPaths(raw.stacks),
        ignore: ['**/bin/**', '**/obj/**', '**/node_modules/**', '**/dist/**', '**/coverage/**'],
        ...checks.jscpd,
      }),
      gitleaks: policy(ALL, 300, checks.gitleaks ?? {}),
      'osv-scanner': policy(PUSH, 600, { config: 'osv-scanner.toml', paths: ['.'], ...checks['osv-scanner'] }),
      tsc: policy(ALL, 600, checks.tsc ?? {}),
      eslint: policy(ALL, 600, checks.eslint ?? {}),
      prettier: policy(ALL, 300, checks.prettier ?? {}),
      vitest: policy(ALL, 1800, checks.vitest ?? {}),
      'ts-crap': policy(PUSH, 60, { limit: 10, ...checks['ts-crap'] }),
      'stryker-net': policy(PUSH, 7200, checks['stryker-net'] ?? {}),
      'stryker-js': policy(PUSH, 7200, { sandbox: /** @type {const} */ ('package'), ...checks['stryker-js'] }),
      codescene: policy(ALL, 600, { target: 10, unscored: [], ...checks.codescene }),
      semgrep: policy(PUSH, 900, { configs: ['p/typescript', 'p/react', 'p/javascript'], ...checks.semgrep }),
    },
    tools: raw.tools ?? {},
  };
}

/**
 * Paths covered by a stack with a recipe (Python has none).
 * @param {{ dotnet?: { paths: string[] }, typescript?: { paths: string[] } }} stacks
 */
export function gatedPaths(stacks) {
  return [...(stacks.dotnet?.paths ?? []), ...(stacks.typescript?.paths ?? [])];
}

/** @param {unknown} value @returns {string} */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** @param {string} text */
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
