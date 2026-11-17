import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { NodeToolError, findLock, lockedPackage } from '../runner/node-tools.mjs';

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

describe('findLock', () => {
  test('a lock file without packages names its lockfileVersion', () => {
    const dir = pkgDir({ lockfileVersion: 1, dependencies: {} });
    expect(() => findLock(dir, dir)).toThrow(/is lockfileVersion 1; the runner reads version 2 or 3/);
  });

  test('a lock entry of the wrong shape is a NodeToolError', () => {
    // It used to be read as is: a numeric version only failed later, as a version mismatch.
    const dir = pkgDir({ lockfileVersion: 3, packages: { '': {}, 'node_modules/foo': { version: 1 } } });
    expect(() => findLock(dir, dir)).toThrow(NodeToolError);
    expect(() => findLock(dir, dir)).toThrow('packages["node_modules/foo"] is not a valid entry');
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
          bin: { foo: 'bin/foo.js', bad: 1 },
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
});
