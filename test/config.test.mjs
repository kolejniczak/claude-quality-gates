import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ConfigError, loadConfig } from '../runner/config.mjs';

/** @param {unknown} content raw string or object to serialise */
function repoWith(content) {
  const root = mkdtempSync(join(tmpdir(), 'qg-config-'));
  mkdirSync(join(root, '.claude'));
  writeFileSync(
    join(root, '.claude', 'quality-gates.json'),
    typeof content === 'string' ? content : JSON.stringify(content),
  );
  return root;
}

const minimal = { stacks: { dotnet: { paths: ['connector'], solution: 'connector/App.slnx' } } };

describe('loadConfig', () => {
  test('fills per-check policy defaults', () => {
    const { config } = loadConfig(repoWith(minimal));
    expect(config.outputDir).toBe('.metrics/quality-gates');
    expect(config.criticalPaths).toEqual(['**']);
    expect(config.stacks.dotnet?.excludeAssemblies).toEqual(['*.Tests']);
    expect(config.checks.crap).toEqual({ required: true, runOn: ['push', 'manual'], timeoutSeconds: 60, limit: 10 });
    expect(config.checks['dotnet-tests']).toMatchObject({ required: true, runOn: ['commit', 'push', 'manual'] });
    expect(config.checks.gitleaks.runOn).toEqual(['commit', 'push', 'manual']);
    expect(config.checks['osv-scanner']).toMatchObject({ config: 'osv-scanner.toml', paths: ['.'] });
    expect(config.checks.jscpd).toMatchObject({ paths: ['connector'], ignore: ['**/bin/**', '**/obj/**', '**/node_modules/**', '**/dist/**', '**/coverage/**'] });
  });

  test('gates TypeScript packages, and TS CRAP is advisory until its proof of concept passes', () => {
    const { config } = loadConfig(repoWith({ stacks: { typescript: { paths: ['frontend'] } } }));
    expect(config.stacks.typescript).toEqual({ paths: ['frontend'] });
    expect(config.checks['ts-crap']).toMatchObject({ required: false, limit: 10, runOn: ['push', 'manual'] });
    expect(config.checks.codescene).toMatchObject({ required: true, target: 10, runOn: ['commit', 'push', 'manual'] });
    expect(config.checks.semgrep.configs).toEqual(['p/typescript', 'p/react', 'p/javascript']);
    expect(config.checks['stryker-js'].runOn).toEqual(['push', 'manual']);
    expect(config.checks.jscpd.paths).toEqual(['frontend']);
  });

  test('keeps what the repo sets over the defaults', () => {
    const { config } = loadConfig(
      repoWith({ ...minimal, checks: { crap: { limit: 8, required: false }, jscpd: { paths: ['connector/src'] } } }),
    );
    expect(config.checks.crap).toMatchObject({ limit: 8, required: false, runOn: ['push', 'manual'] });
    expect(config.checks.jscpd.paths).toEqual(['connector/src']);
  });

  test('is a ConfigError naming the file when it is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'qg-config-'));
    expect(() => loadConfig(root)).toThrow(ConfigError);
    expect(() => loadConfig(root)).toThrow(/quality-gates\.json/);
  });

  test('is a ConfigError when the file is not JSON', () => {
    expect(() => loadConfig(repoWith('{ "stacks": '))).toThrow(/not valid JSON/);
  });

  test('is a ConfigError listing every schema violation with its location', () => {
    const root = repoWith({ stacks: { dotnet: { paths: [] } }, checks: { crap: { limit: -1 } }, colour: 'red' });
    let error;
    try {
      loadConfig(root);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const message = String(/** @type {Error} */ (error).message);
    expect(message).toContain('/stacks/dotnet: missing required property "solution"');
    expect(message).toContain('/stacks/dotnet/paths: needs at least 1 item');
    expect(message).toContain('/checks/crap/limit: must be greater than 0');
    expect(message).toContain('(root): unknown property "colour"');
  });

  test('rejects a path that leaves the repo', () => {
    expect(() => loadConfig(repoWith({ stacks: { python: { paths: ['../other'] } } }))).toThrow(/\/stacks\/python\/paths\/0/);
  });

  test('rejects an unknown runOn value', () => {
    expect(() => loadConfig(repoWith({ ...minimal, checks: { gitleaks: { runOn: ['nightly'] } } }))).toThrow(
      /\/checks\/gitleaks\/runOn\/0: must be one of commit, push, manual/,
    );
  });

  test('hashes the effective config: key order does not matter, a value does', () => {
    const a = loadConfig(repoWith({ stacks: minimal.stacks, checks: { crap: { limit: 10, required: true } } })).hash;
    const b = loadConfig(repoWith({ checks: { crap: { required: true, limit: 10 } }, stacks: minimal.stacks })).hash;
    const c = loadConfig(repoWith({ stacks: minimal.stacks, checks: { crap: { limit: 9 } } })).hash;
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
