import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { NodeToolError, findLock, installedPackage, lockedPackage, resolveNodeTool } from '../runner/node-tools.mjs';

/** A folder with a package-lock.json and, per package, an installed package.json. */
function pkgDir(/** @type {unknown} */ lock, /** @type {Record<string, unknown>} */ installed = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qg-node-tools-'));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
  for (const [name, manifest] of Object.entries(installed)) {
    mkdirSync(join(dir, 'node_modules', name), { recursive: true });
    writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify(manifest));
  }
  return dir;
}

/** A lock file that pins each package (its path under node_modules) at its version. */
const lockOf = (/** @type {Record<string, string>} */ versions) => ({
  lockfileVersion: 3,
  packages: /** @type {Record<string, unknown>} */ ({
    '': {},
    ...Object.fromEntries(Object.entries(versions).map(([name, version]) => [`node_modules/${name}`, { version }])),
  }),
});

/** A package `foo` locked and installed at 1.2.3, with these extra manifest fields. */
const fooDir = (/** @type {Record<string, unknown>} */ fields) => pkgDir(lockOf({ foo: '1.2.3' }), { foo: { version: '1.2.3', ...fields } });

/** toThrow with an error object compares the whole message. */
const nodeToolError = (/** @type {string} */ message) => new NodeToolError(message);

describe('findLock', () => {
  test('a lock file without packages names its lockfileVersion', () => {
    const dir = pkgDir({ lockfileVersion: 1, dependencies: {} });
    expect(() => findLock(dir, dir)).toThrow(/is lockfileVersion 1; the runner reads version 2 or 3/);
  });

  // A lock entry of the wrong shape used to be read as is: a numeric version only failed later, as a version mismatch.
  test.each([
    ['not a JSON object', [1], '(root): must be object in [1]'],
    ['packages that is not an object', { lockfileVersion: 3, packages: 'x' }, '/packages: must be object in "x"'],
    ['an entry of the wrong shape', { lockfileVersion: 3, packages: { '': {}, 'node_modules/foo': { version: 1 } } }, '/packages/node_modules~1foo/version: must be string in 1'],
  ])('a lock that is %s cannot be read', (_, lock, reason) => {
    const dir = pkgDir(lock);
    expect(() => findLock(dir, dir)).toThrow(nodeToolError(`${join(dir, 'package-lock.json')} cannot be read: ${reason}`));
  });
});

describe('lockedPackage', () => {
  test('returns the locked version and the manifest fields the runner reads', () => {
    const dir = pkgDir(
      { lockfileVersion: 3, packages: { '': {}, 'node_modules/foo': { version: '1.2.3' }, 'node_modules/opt': { version: '1.0.0', optional: true } } },
      {
        foo: {
          name: 'foo',
          version: '1.2.3',
          bin: { foo: 'bin/foo.js' },
          exports: { '.': { import: './index.mjs', require: './index.cjs' }, './deep': { import: { default: './deep.mjs' } } },
          main: 'index.js',
        },
      },
    );
    expect(lockedPackage(dir, dir, 'foo')).toEqual({
      version: '1.2.3',
      dir: join(dir, 'node_modules', 'foo'),
      manifest: {
        version: '1.2.3',
        main: 'index.js',
        bin: { foo: 'bin/foo.js' },
        exports: { '.': { import: './index.mjs', default: undefined }, './deep': { import: undefined, default: undefined } },
      },
    });
  });

  test('an installed version other than the locked one is a NodeToolError', () => {
    const dir = pkgDir({ lockfileVersion: 3, packages: { 'node_modules/foo': { version: '1.2.3' } } }, { foo: { version: '1.2.4' } });
    expect(() => lockedPackage(dir, dir, 'foo')).toThrow('foo 1.2.4 is installed in ., but the lock file pins 1.2.3. Run: npm ci');
  });

  test.each([
    ['a string bin and string exports', { bin: 'cli.js', exports: './index.mjs' }, { bin: 'cli.js', exports: './index.mjs' }],
    ['an export target that is neither a string nor an object, which is dropped', { exports: { '.': './a.mjs', './n': 1, './z': null } }, { exports: { '.': './a.mjs' } }],
    ['a main of false (no entry point), read as none', { main: false }, {}],
  ])('reads %s', (_, fields, expected) => {
    const dir = fooDir(fields);
    expect(lockedPackage(dir, dir, 'foo').manifest).toStrictEqual({ version: '1.2.3', main: undefined, ...expected });
  });

  // These were read leniently: a field of the wrong type was left out (a numeric version then failed as a version mismatch).
  test.each([
    ['a numeric version', { version: 5 }, '/version: must be string in 5'],
    ['a numeric main', { main: 1 }, '/main: must be string or boolean in 1'],
    ['a numeric bin', { bin: 1 }, '/bin: must be string or object in 1'],
    ['a bin with a numeric script', { bin: { foo: 'bin/foo.js', bad: 1 } }, '/bin/bad: must be string in 1'],
    ['numeric exports', { exports: 1 }, '/exports: must be string or object in 1'],
  ])('an installed package.json with %s cannot be read', (_, fields, reason) => {
    const dir = fooDir(fields);
    expect(() => lockedPackage(dir, dir, 'foo')).toThrow(nodeToolError(`${join(dir, 'node_modules', 'foo', 'package.json')} cannot be read: ${reason}`));
  });

  test('an installed package.json that is not a JSON object is a NodeToolError', () => {
    const dir = pkgDir(lockOf({ foo: '1.2.3' }), { foo: ['1.2.3'] });
    expect(() => lockedPackage(dir, dir, 'foo')).toThrow(
      nodeToolError(`${join(dir, 'node_modules', 'foo', 'package.json')} cannot be read: (root): must be object in ["1.2.3"]`),
    );
  });

  test('a package below the lock file uses the copy in a parent node_modules', () => {
    const dir = fooDir({});
    const sub = join(dir, 'packages', 'web');
    mkdirSync(sub, { recursive: true });
    expect(lockedPackage(dir, sub, 'foo')).toStrictEqual({ version: '1.2.3', dir: join(dir, 'node_modules', 'foo'), manifest: { version: '1.2.3', main: undefined } });
  });

  test('another package installed at a version other than the locked one is a NodeToolError', () => {
    const dir = pkgDir(lockOf({ foo: '1.2.3', bar: '2.0.0' }), { foo: { version: '1.2.3' }, bar: { version: '2.0.1' } });
    expect(() => lockedPackage(dir, dir, 'foo')).toThrow(
      nodeToolError('node_modules in . does not match package-lock.json: bar 2.0.1 installed, 2.0.0 locked. Run: npm ci'),
    );
  });

  test('more than five problems are counted; optional, linked, unversioned and other folders are skipped', () => {
    const lock = lockOf({ foo: '1.2.3', a: '1.0.0', '@s/b': '1.0.0', 'c/node_modules/d': '1.0.0', e: '1.0.0', f: '1.0.0', g: '1.0.0' });
    Object.assign(lock.packages, {
      'node_modules/opt': { version: '1.0.0', optional: true },
      'node_modules/lnk': { version: '1.0.0', link: true },
      'node_modules/nov': {},
      'tools/x': { version: '1.0.0' },
    });
    const dir = pkgDir(lock, { foo: { version: '1.2.3' } });
    expect(() => lockedPackage(dir, dir, 'foo')).toThrow(
      nodeToolError(
        'node_modules in . does not match package-lock.json: a 1.0.0 missing, @s/b 1.0.0 missing, d 1.0.0 missing, e 1.0.0 missing, f 1.0.0 missing, and 1 more. Run: npm ci',
      ),
    );
  });
});

describe('installedPackage', () => {
  test('without the lock folder on the way up, the walk stops at the filesystem root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qg-node-tools-'));
    expect(installedPackage(join(dir, 'elsewhere'), dir, 'qg-no-such-package-anywhere')).toBe(null);
  });
});

describe('resolveNodeTool', () => {
  /** A command that runs a Node script printing `output`. */
  const printing = (/** @type {string} */ dir, /** @type {string} */ output) => {
    const script = join(dir, 'fake-tool.mjs');
    writeFileSync(script, `console.log(${JSON.stringify(output)});\n`);
    return [process.execPath, script];
  };

  test.each([
    ['the wrong version', 'foo 9.9.9', '9.9.9'],
    ['no version', 'foo', '(none)'],
  ])('an override that reports %s is a NodeToolError', async (_, output, shown) => {
    const dir = fooDir({});
    await expect(resolveNodeTool({ repoRoot: dir, pkgDir: dir, pkg: 'foo', bin: 'foo', override: printing(dir, output) })).rejects.toThrow(
      nodeToolError(`foo reports version ${shown}, but the lock file pins foo 1.2.3.`),
    );
  });

  test.each([
    ['a string bin, named after the package', '@s/foo', 'cli.js', join('@s', 'foo', 'cli.js')],
    ['a bin map', 'foo', { foo: 'bin/foo.js', other: 'bin/other.js' }, join('foo', 'bin', 'foo.js')],
  ])('without an override, runs the executable from %s with this Node', async (_, pkg, bin, script) => {
    const dir = pkgDir(lockOf({ [pkg]: '1.2.3' }), { [pkg]: { version: '1.2.3', bin } });
    expect(await resolveNodeTool({ repoRoot: dir, pkgDir: dir, pkg, bin: 'foo' })).toStrictEqual({
      command: [process.execPath, join(dir, 'node_modules', script)],
      version: '1.2.3',
    });
  });

  test.each([
    ['a bin map without it', { bin: { other: 'bin/other.js' } }],
    ['no bin', {}],
  ])('without an override, a missing executable (%s) is a NodeToolError', async (_, fields) => {
    const dir = fooDir(fields);
    await expect(resolveNodeTool({ repoRoot: dir, pkgDir: dir, pkg: 'foo', bin: 'foo' })).rejects.toThrow(nodeToolError('foo 1.2.3 has no "foo" executable.'));
  });
});
