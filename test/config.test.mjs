import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ConfigError, loadConfig } from '../runner/config.mjs';
import { isObject, parseJson } from '../runner/json.mjs';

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

const minimal = { stacks: { dotnet: { paths: ['backend'], solution: 'backend/App.slnx' } } };

describe('loadConfig', () => {
  test('fills per-check policy defaults', () => {
    const { config } = loadConfig(repoWith(minimal));
    expect(config.outputDir).toBe('.metrics/quality-gates');
    expect(config.criticalPaths).toEqual(['**']);
    expect(config.stacks.dotnet?.excludeAssemblies).toEqual(['*.Tests']);
    expect(config.checks.crap).toEqual({ enabled: true, required: true, runOn: ['push', 'manual'], timeoutSeconds: 60, limit: 10 });
    expect(config.checks['dotnet-tests']).toMatchObject({ required: true, runOn: ['commit', 'push', 'manual'] });
    expect(config.checks.gitleaks.runOn).toEqual(['commit', 'push', 'manual']);
    expect(config.checks['osv-scanner']).toMatchObject({ config: 'osv-scanner.toml', paths: ['.'] });
    expect(config.checks.jscpd).toMatchObject({ paths: ['backend'], ignore: ['**/bin/**', '**/obj/**', '**/node_modules/**', '**/dist/**', '**/coverage/**'] });
  });

  test('gates TypeScript packages; TS CRAP blocks now that its proof of concept passed', () => {
    const { config } = loadConfig(repoWith({ stacks: { typescript: { paths: ['frontend'] } } }));
    expect(config.stacks.typescript).toEqual({ paths: ['frontend'] });
    expect(config.checks['ts-crap']).toMatchObject({ required: true, limit: 10, runOn: ['push', 'manual'] });
    expect(config.checks.codescene).toMatchObject({ required: true, target: 10, runOn: ['commit', 'push', 'manual'] });
    expect(config.checks.semgrep.configs).toEqual(['p/typescript', 'p/react', 'p/javascript']);
    expect(config.checks['stryker-js'].runOn).toEqual(['push', 'manual']);
    expect(config.checks.jscpd.paths).toEqual(['frontend']);
  });

  test('the schema, the runner and the defaults name the same checks with the same settings', async () => {
    // RawConfig and Config restate the schema in JSDoc; this catches a check or setting added to
    // one of them and not the others.
    const { CHECKS } = await import('../runner/run.mjs');
    const schema = parseJson(readFileSync(new URL('../schema/quality-gates.schema.json', import.meta.url), 'utf8'));
    const checks = isObject(schema) && isObject(schema.properties) && isObject(schema.properties.checks) ? schema.properties.checks.properties : undefined;
    if (!isObject(checks)) throw new Error('the schema has no checks');
    /** The settings the schema lets a repo give one check. @param {string} name */
    const settable = (name) => {
      const check = checks[name];
      return isObject(check) && isObject(check.properties) ? Object.keys(check.properties) : [];
    };
    const inSchema = checks;
    const { config } = loadConfig(repoWith(minimal));
    const names = (/** @type {string[]} */ list) => [...list].sort();
    expect(names(Object.keys(inSchema))).toEqual(names(CHECKS.map((c) => c.name)));
    expect(names(Object.keys(config.checks))).toEqual(names(Object.keys(inSchema)));
    for (const [name, policy] of Object.entries(config.checks)) {
      // Every default setting is one the schema lets a repo set (required/optional settings aside).
      expect(Object.keys(policy).filter((k) => !settable(name).includes(k)), name).toEqual([]);
    }
  });

  test('keeps what the repo sets over the defaults', () => {
    const { config } = loadConfig(
      repoWith({ ...minimal, checks: { crap: { limit: 8, required: false }, jscpd: { paths: ['backend/src'] } } }),
    );
    expect(config.checks.crap).toMatchObject({ limit: 8, required: false, runOn: ['push', 'manual'] });
    expect(config.checks.jscpd.paths).toEqual(['backend/src']);
  });

  test('keeps a check the repo turns off', () => {
    const { config } = loadConfig(repoWith({ ...minimal, checks: { gitleaks: { enabled: false } } }));
    expect(config.checks.gitleaks).toEqual({ enabled: false, required: true, runOn: ['commit', 'push', 'manual'], timeoutSeconds: 300 });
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

  // A stack path is matched literally (exact or a descendant): a glob or a second spelling of the
  // same folder would make the checks disagree on which files are in the stack.
  test.each(['packages/*', 'src/?', 'frontend/', './frontend', 'a/./b', 'a/.', 'a//b', '..', 'a/../b', '/abs', 'C:/x', 'a\\b', '.a/..'])(
    'rejects %j as a stack, jscpd or osv-scanner path, saying why',
    (path) => {
      for (const [config, pointer] of /** @type {const} */ ([
        [{ stacks: { typescript: { paths: [path] } } }, '/stacks/typescript/paths/0'],
        [{ stacks: { dotnet: { paths: [path], solution: 'App.slnx' } } }, '/stacks/dotnet/paths/0'],
        [{ stacks: { python: { paths: [path] } } }, '/stacks/python/paths/0'],
        [{ ...minimal, checks: { jscpd: { paths: [path] } } }, '/checks/jscpd/paths/0'],
        [{ ...minimal, checks: { 'osv-scanner': { paths: [path] } } }, '/checks/osv-scanner/paths/0'],
      ])) {
        expect(() => loadConfig(repoWith(config)), pointer).toThrow(`${pointer}: "${path}" is not allowed: a literal repo-relative path`);
      }
    },
  );

  test('accepts the repo root, short and dotted names, nested folders and files as literal paths', () => {
    const python = ['x', 'ab', 'main.py', '.github/workflows', 'tools/a.b/c'];
    const { config } = loadConfig(
      repoWith({
        stacks: { typescript: { paths: ['.'] }, dotnet: { paths: ['backend/src'], solution: 'App.slnx' }, python: { paths: python } },
        checks: { jscpd: { paths: ['backend/src', 'main.py'] }, 'osv-scanner': { paths: ['frontend/package-lock.json'] } },
      }),
    );
    expect(config.stacks.python?.paths).toEqual(python);
  });

  describe('codescene.unscored', () => {
    const blob = 'a'.repeat(40);
    /** @param {unknown} entry */
    const withWaiver = (entry) => repoWith({ ...minimal, checks: { codescene: { unscored: [entry] } } });

    test('defaults to no waivers, and accepts a literal path, a 40-hex blob and a reason', () => {
      expect(loadConfig(repoWith(minimal)).config.checks.codescene.unscored).toEqual([]);
      const entry = { path: 'tools/run.mjs', blob, reason: 'top-level CLI script, reviewed' };
      expect(loadConfig(withWaiver(entry)).config.checks.codescene.unscored).toEqual([entry]);
    });

    test.each([
      ['a short blob', { blob: 'a'.repeat(39) }, '/checks/codescene/unscored/0/blob'],
      ['an uppercase blob', { blob: 'A'.repeat(40) }, '/checks/codescene/unscored/0/blob'],
      ['a SHA-256 blob', { blob: 'a'.repeat(64) }, '/checks/codescene/unscored/0/blob'],
      ['an empty reason', { reason: '' }, '/checks/codescene/unscored/0/reason'],
      ['a whitespace-only reason', { reason: ' \t\n' }, '/checks/codescene/unscored/0/reason'],
      ['a glob path', { path: 'tools/*.mjs' }, '/checks/codescene/unscored/0/path'],
      ['a dotted path', { path: './tools/run.mjs' }, '/checks/codescene/unscored/0/path'],
      ['a backslash path', { path: 'tools\\run.mjs' }, '/checks/codescene/unscored/0/path'],
    ])('refuses %s', (_, change, pointer) => {
      const entry = { path: 'tools/run.mjs', blob, reason: 'reviewed', ...change };
      expect(() => loadConfig(withWaiver(entry))).toThrow(`${pointer}: `);
    });

    test.each(['path', 'blob', 'reason'])('refuses an entry without %s', (key) => {
      const entry = /** @type {Record<string, string>} */ ({ path: 'tools/run.mjs', blob, reason: 'reviewed' });
      delete entry[key];
      expect(() => loadConfig(withWaiver(entry))).toThrow(`/checks/codescene/unscored/0: missing required property "${key}"`);
    });
  });

  // outputDir is one folder, matched literally (StrykerJS leaves exactly it out of a repo sandbox):
  // a second spelling such as "out/" or "./out" is refused, as for stack paths.
  test.each(['out/', './out', '.', 'out/*', 'a//b', '../out', '/out', 'a\\b'])('rejects %j as outputDir, saying why', (dir) => {
    expect(() => loadConfig(repoWith({ ...minimal, outputDir: dir }))).toThrow(`/outputDir: "${dir}" is not allowed: a literal repo-relative folder`);
  });

  test('accepts a folder or a nested folder as outputDir', () => {
    expect(loadConfig(repoWith({ ...minimal, outputDir: 'out' })).config.outputDir).toBe('out');
    expect(loadConfig(repoWith({ ...minimal, outputDir: '.metrics/qg' })).config.outputDir).toBe('.metrics/qg');
  });

  test('criticalPaths take repo-relative globs', () => {
    const { config } = loadConfig(repoWith({ ...minimal, criticalPaths: ['backend/src/**', 'backend/*.cs', 'src/a?.ts'] }));
    expect(config.criticalPaths).toEqual(['backend/src/**', 'backend/*.cs', 'src/a?.ts']);
    expect(() => loadConfig(repoWith({ ...minimal, criticalPaths: ['../**'] }))).toThrow(
      '/criticalPaths/0: "../**" is not allowed: a repo-relative glob',
    );
  });

  test('criticalPaths take ! exclusions, alone or after includes', () => {
    const paths = ['src/**', '!**/Migrations/**', '!**/*Dto.cs'];
    expect(loadConfig(repoWith({ ...minimal, criticalPaths: paths })).config.criticalPaths).toEqual(paths);
    expect(loadConfig(repoWith({ ...minimal, criticalPaths: ['!**/crud/**'] })).config.criticalPaths).toEqual(['!**/crud/**']);
  });

  test.each(['!', '!!src/**', '!/src/**', '!C:/src/**', '!c:src', '!../**', '!src/../x', '!src\\crud'])('criticalPaths refuse %j, naming the entry', (entry) => {
    expect(() => loadConfig(repoWith({ ...minimal, criticalPaths: ['src/**', entry] }))).toThrow(
      new ConfigError(
        `.claude/quality-gates.json does not match the schema:\n  /criticalPaths/1: "${entry}" is not allowed: a repo-relative glob, optionally after one ! that excludes: not absolute, no drive letter, no .., no backslash, and a glob after the !`,
      ),
    );
  });

  test('the schema describes the ! form, and only criticalPaths use the globs that take it', () => {
    const text = readFileSync(new URL('../schema/quality-gates.schema.json', import.meta.url), 'utf8');
    const schema = /** @type {{ properties: { criticalPaths: { description: string, $ref: string } } }} */ (parseJson(text));
    expect(schema.properties.criticalPaths.description).toContain('a leading ! excludes');
    expect(text.split(`"${schema.properties.criticalPaths.$ref}"`)).toHaveLength(2);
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
