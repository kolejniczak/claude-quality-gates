import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validate } from './json-schema.mjs';

export const CONFIG_PATH = '.claude/quality-gates.json';
const SCHEMA = JSON.parse(readFileSync(new URL('../schema/quality-gates.schema.json', import.meta.url), 'utf8'));

/**
 * @typedef {'commit' | 'push' | 'manual'} Mode
 * @typedef {{ required: boolean, runOn: Mode[], timeoutSeconds: number }} Policy
 * @typedef {{
 *   baseBranch?: string,
 *   outputDir: string,
 *   stacks: {
 *     dotnet?: { paths: string[], solution: string, excludeAssemblies: string[] },
 *     python?: { paths: string[] },
 *   },
 *   criticalPaths: string[],
 *   checks: {
 *     'dotnet-tests': Policy,
 *     crap: Policy & { limit: number },
 *     jscpd: Policy & { paths: string[], format?: string, ignore: string[], minTokens?: number },
 *     gitleaks: Policy,
 *     'osv-scanner': Policy & { config: string, paths: string[] },
 *   },
 *   tools: Record<string, { command: string[] }>,
 * }} Config
 * @typedef {keyof Config['checks']} CheckName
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
    raw = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`${CONFIG_PATH} is not valid JSON: ${e instanceof Error ? e.message : e}`);
  }
  const problems = validate(raw, SCHEMA);
  if (problems.length > 0) {
    throw new ConfigError(`${CONFIG_PATH} does not match the schema:\n  ${problems.join('\n  ')}`);
  }
  const config = withDefaults(raw);
  return { config, hash: sha256(canonicalJson(config)), path };
}

/**
 * @param {any} raw schema-valid config
 * @returns {Config}
 */
function withDefaults(raw) {
  const checks = raw.checks ?? {};
  const dotnet = raw.stacks.dotnet && { excludeAssemblies: ['*.Tests'], ...raw.stacks.dotnet };
  /** @param {Mode[]} runOn @param {number} timeoutSeconds @param {any} set */
  const policy = (runOn, timeoutSeconds, set) => ({ required: true, runOn, timeoutSeconds, ...set });
  return {
    ...(raw.baseBranch ? { baseBranch: raw.baseBranch } : {}),
    outputDir: raw.outputDir ?? '.metrics/quality-gates',
    stacks: { ...(dotnet ? { dotnet } : {}), ...(raw.stacks.python ? { python: raw.stacks.python } : {}) },
    criticalPaths: raw.criticalPaths ?? ['**'],
    checks: {
      'dotnet-tests': policy(ALL, 1800, checks['dotnet-tests']),
      crap: policy(PUSH, 60, { limit: 10, ...checks.crap }),
      jscpd: policy(PUSH, 600, {
        paths: gatedPaths(raw.stacks),
        ignore: ['**/bin/**', '**/obj/**'],
        ...checks.jscpd,
      }),
      gitleaks: policy(ALL, 300, checks.gitleaks),
      'osv-scanner': policy(PUSH, 600, { config: 'osv-scanner.toml', paths: ['.'], ...checks['osv-scanner'] }),
    },
    tools: raw.tools ?? {},
  };
}

/**
 * Paths covered by a stack with a recipe (Python has none).
 * @param {{ dotnet?: { paths: string[] } }} stacks
 */
export function gatedPaths(stacks) {
  return [...(stacks.dotnet?.paths ?? [])];
}

/** @param {unknown} value @returns {string} */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** @param {string} text */
export const sha256 = (text) => createHash('sha256').update(text).digest('hex');
