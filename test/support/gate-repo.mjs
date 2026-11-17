import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../../runner/cli.mjs';
import { lines, makeRepo } from './git-repo.mjs';

/**
 * A git repo with a quality-gates config whose tools are fake Node scripts.
 * @param {{ config?: Record<string, any>, tools?: Record<string, string> }} [options]
 *   tools: name -> script body; the body sees `args` (string[]) and `fs`, `path`.
 */
export function gateRepo(options = {}) {
  const repo = makeRepo('qg-gates-');
  repo.write('.gitignore', '.metrics/\n.claude/\n.fake/\nnode_modules/\n');
  repo.write('app/src/Demo.Core/Demo.Core.csproj', '<Project Sdk="Microsoft.NET.Sdk" />\n');
  repo.write('app/src/Demo.Core/Calc.cs', lines(80, '//'));
  repo.write('app/Demo.slnx', '<Solution />\n');
  repo.write('docs/readme.md', 'hello\n');
  repo.commitAll('base');

  /** @type {Record<string, { command: string[] }>} */
  const tools = {};
  for (const [name, body] of Object.entries(options.tools ?? {})) {
    tools[name] = { command: fakeTool(repo.root, name, body) };
  }
  const config = {
    stacks: { dotnet: { paths: ['app'], solution: 'app/Demo.slnx' } },
    ...options.config,
    tools: { ...tools, ...options.config?.tools },
  };
  repo.write('.claude/quality-gates.json', JSON.stringify(config, null, 2));

  return {
    ...repo,
    /** Arguments each call of a fake tool received. @param {string} name @returns {string[][]} */
    calls(name) {
      const file = join(repo.root, '.fake', `${name}.calls`);
      return existsSync(file)
        ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
        : [];
    },
    /** @param {string[]} argv @param {{ now?: Date }} [o] */
    async gate(argv, o = {}) {
      /** @type {string[]} */
      const out = [];
      const code = await main(['--repo', repo.root, ...argv], {
        log: (l) => out.push(l),
        now: o.now ? () => /** @type {Date} */ (o.now) : undefined,
      });
      const last = join(repo.root, '.metrics', 'quality-gates', 'last-run.json');
      const report = existsSync(last) ? JSON.parse(readFileSync(last, 'utf8')) : null;
      return { code, output: out.join('\n'), report, result: (/** @type {string} */ check) => report?.results.find((/** @type {any} */ r) => r.check === check) };
    },
  };
}

/**
 * A TypeScript package at `dir` whose lock file pins `locked` and whose node_modules holds
 * `installed` (default: the locked versions). Not committed.
 * @param {{ write: (path: string, content: string) => unknown }} repo
 * @param {string} dir
 * @param {Record<string, string>} locked package -> version
 * @param {Record<string, string>} [installed]
 */
export function tsPackage(repo, dir, locked, installed = locked) {
  repo.write(`${dir}/package.json`, JSON.stringify({ name: 'web', private: true, devDependencies: locked }, null, 2));
  const packages = Object.fromEntries(Object.entries(locked).map(([n, v]) => [`node_modules/${n}`, { version: v, dev: true }]));
  repo.write(`${dir}/package-lock.json`, JSON.stringify({ name: 'web', lockfileVersion: 3, packages: { '': {}, ...packages } }, null, 2));
  for (const [name, version] of Object.entries(installed)) {
    repo.write(`${dir}/node_modules/${name}/package.json`, JSON.stringify({ name, version, bin: {} }));
  }
  repo.write(`${dir}/tsconfig.json`, '{ "compilerOptions": { "strict": true } }\n');
  repo.write(`${dir}/src/app.ts`, 'export const one = 1;\n');
}

/**
 * @param {string} root
 * @param {string} name
 * @param {string} body
 */
function fakeTool(root, name, body) {
  const dir = join(root, '.fake');
  const script = join(dir, `${name}.mjs`);
  const calls = join(dir, `${name}.calls`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    script,
    [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'const args = process.argv.slice(2);',
      `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');`,
      '/** @param {string} flag */ const arg = (flag) => args[args.indexOf(flag) + 1];',
      body,
    ].join('\n'),
  );
  return [process.execPath, script];
}
