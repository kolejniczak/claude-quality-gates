import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../../runner/cli.mjs';
import { isObject, parseJson } from '../../runner/json.mjs';
import { lines, makeRepo } from './git-repo.mjs';

/** What runGates writes to last-run.json. @typedef {Awaited<ReturnType<typeof import('../../runner/run.mjs').runGates>>} RunReport */

/**
 * last-run.json, checked as a run report: a verdict and a results list of checks with a status.
 * @param {string} text
 * @returns {RunReport}
 */
function readRunReport(text) {
  const raw = parseJson(text);
  const valid =
    isObject(raw) &&
    typeof raw.verdict === 'string' &&
    Array.isArray(raw.results) &&
    raw.results.every((r) => isObject(r) && typeof r.check === 'string' && typeof r.status === 'string' && Array.isArray(r.findings));
  if (!valid) throw new Error(`last-run.json is not a run report: ${text.slice(0, 200)}`);
  return /** @type {RunReport} */ (raw);
}

/** A config whose TypeScript stack is the whole repo, so a file at the repo root is in scope. */
export const TS_AT_ROOT = { stacks: { typescript: { paths: ['.'] } } };

/**
 * A git repo with a quality-gates config whose tools are fake Node scripts.
 * @param {{ config?: Record<string, unknown>, tools?: Record<string, string> }} [options]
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
    tools: { ...tools, ...(isObject(options.config?.tools) ? options.config.tools : {}) },
  };
  repo.write('.claude/quality-gates.json', JSON.stringify(config, null, 2));

  /** Arguments each call of a fake tool received. @param {string} name @returns {string[][]} */
  const calls = (name) => {
    const file = join(repo.root, '.fake', `${name}.calls`);
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').trim().split('\n').map((l) => {
      const args = parseJson(l);
      if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) throw new Error(`a fake ${name} call is not a list of arguments: ${l}`);
      return /** @type {string[]} */ (args);
    });
  };

  return {
    ...repo,
    calls,
    /** The arguments of the last call a fake tool received; a test fails here when it had none. @param {string} name */
    lastCall(name) {
      const last = calls(name).at(-1);
      if (!last) throw new Error(`the fake ${name} was never called`);
      return last;
    },
    /**
     * Change the repo's quality-gates config in place.
     * @param {(config: Record<string, unknown> & { stacks: Record<string, unknown> }) => void} change
     */
    configure(change) {
      const path = join(repo.root, '.claude', 'quality-gates.json');
      const config = parseJson(readFileSync(path, 'utf8'));
      if (!isObject(config) || !isObject(config.stacks)) throw new Error('the test config has no stacks');
      change(/** @type {Record<string, unknown> & { stacks: Record<string, unknown> }} */ (config));
      repo.write('.claude/quality-gates.json', JSON.stringify(config, null, 2));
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
      const report = existsSync(last) ? readRunReport(readFileSync(last, 'utf8')) : null;
      return {
        code,
        output: out.join('\n'),
        report,
        /** The run's report; a test that expects one fails here when the run wrote none. */
        ran: () => {
          if (!report) throw new Error(`the run wrote no last-run.json:\n${out.join('\n')}`);
          return report;
        },
        /** The result of one check in the run; a test fails here when that check did not run. @param {string} check */
        result: (/** @type {string} */ check) => {
          const found = report?.results.find((r) => r.check === check);
          if (!found) throw new Error(`check ${check} did not run:\n${out.join('\n')}`);
          return found;
        },
      };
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

/** A gate repo, as gateRepo returns it. @typedef {ReturnType<typeof gateRepo>} GateRepo */
