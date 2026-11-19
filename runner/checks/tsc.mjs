import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tail, errorMessage } from '../exec.mjs';
import { isObject, parseJson } from '../json.mjs';
import { forChangedPackages, inRepo, packageTool } from './ts-packages.mjs';

/** @type {import('../run.mjs').Check} */
export const tsc = {
  name: 'tsc',
  kind: 'whole-area',
  applies: (config) => Boolean(config.stacks.typescript),
  run: (ctx) =>
    forChangedPackages(
      ctx,
      (pkg) => packageTool(ctx, pkg, 'typescript', 'tsc'),
      async (pkg, tool) => {
        let projects;
        try {
          projects = ctx.config.checks.tsc.projects ?? defaultProjects(pkg.dir);
        } catch (e) {
          return { status: 'ERROR', error: `${pkg.path}: ${errorMessage(e)}` };
        }
        /** @type {import('../run.mjs').Finding[]} */
        const findings = [];
        for (const project of projects) {
          // The recipe requires strict: true. --showConfig resolves `extends`.
          const shown = await ctx.exec(tool.command, ['--showConfig', '-p', project], { cwd: pkg.dir });
          let resolved;
          try {
            resolved = parseJson(shown.stdout);
          } catch {
            return { status: 'ERROR', error: `${pkg.path}/${project}: tsc --showConfig exited ${shown.exitCode}: ${tail(shown.stdout + shown.stderr)}` };
          }
          if (!(isObject(resolved) && isObject(resolved.compilerOptions) && resolved.compilerOptions.strict === true)) {
            findings.push({ file: inRepo(pkg, project), message: 'strict is not enabled (the recipe requires strict: true)' });
          }
          const run = await ctx.exec(tool.command, ['--noEmit', '--pretty', 'false', '-p', project], { cwd: pkg.dir });
          const diagnostics = parseDiagnostics(`${run.stdout}\n${run.stderr}`);
          // TS5xxx/TS6xxx are option and project errors: tsc did not check the code.
          const broken = diagnostics.filter((d) => /^TS[56]\d{3}$/.test(d.code));
          if (broken.length > 0) {
            return { status: 'ERROR', error: `${pkg.path}/${project}: ${broken.map((d) => `${d.code}: ${d.text}`).join('; ')}` };
          }
          if (run.exitCode === 0 && diagnostics.length === 0) continue;
          if (run.exitCode === 0 || diagnostics.length === 0) {
            return { status: 'ERROR', error: `${pkg.path}/${project}: tsc exited ${run.exitCode} with ${diagnostics.length} diagnostic(s): ${tail(run.stdout + run.stderr)}` };
          }
          for (const d of diagnostics) {
            findings.push({ ...(d.file ? { file: inRepo(pkg, d.file), line: d.line } : {}), message: `${d.code}: ${d.text}` });
          }
        }
        return { status: findings.length ? 'FAIL' : 'PASS', findings, details: { package: pkg.path, projects } };
      },
      (tools) => `typescript ${[...new Set(tools.map((t) => t.version))].join(', ')}`,
    ),
};

/**
 * tsconfig.json, or the projects it references when it is a solution file (no files of its
 * own): `tsc --noEmit -p` on a solution file checks nothing and would pass.
 * @param {string} pkgDir
 * @returns {string[]}
 */
export function defaultProjects(pkgDir) {
  const root = join(pkgDir, 'tsconfig.json');
  if (!existsSync(root)) throw new Error('no tsconfig.json; set checks.tsc.projects');
  const config = parseJsonc(readFileSync(root, 'utf8'));
  if (!isObject(config)) throw new Error('tsconfig.json is not a JSON object');
  if (!isSolution(config)) return ['tsconfig.json'];
  const refs = referencePaths(config.references).map((path) => referencedProject(pkgDir, path));
  if (refs.length === 0) throw new Error('tsconfig.json lists no files and references no projects, so tsc would check nothing');
  return refs;
}

/**
 * A solution file lists no files and includes nothing: it only references other projects.
 * @param {Record<string, unknown>} config
 */
const isSolution = (config) => Array.isArray(config.files) && config.files.length === 0 && !config.include;

/**
 * The project a reference points at, relative to the package: a directory means its
 * tsconfig.json.
 * @param {string} pkgDir
 * @param {string} path
 */
function referencedProject(pkgDir, path) {
  const full = join(pkgDir, path);
  const project = existsSync(full) && statSync(full).isDirectory() ? `${path.replace(/\/$/, '')}/tsconfig.json` : path;
  return project.replace(/^\.\//, '');
}

/**
 * The paths of tsconfig `references`, checked: a list of `{ path: string }`.
 * @param {unknown} references
 * @returns {string[]}
 */
function referencePaths(references) {
  if (references === undefined || references === null) return [];
  if (!Array.isArray(references)) throw new Error('tsconfig.json references is not a list');
  return references.map((r) => {
    if (!isObject(r) || typeof r.path !== 'string') throw new Error(`tsconfig.json has a reference without a path: ${JSON.stringify(r)}`);
    return r.path;
  });
}

/**
 * `file(line,col): error TSnnnn: text` and file-less `error TSnnnn: text` lines.
 * @param {string} output
 */
function parseDiagnostics(output) {
  /** @type {{ file?: string, line?: number, code: string, text: string }[]} */
  const out = [];
  for (const line of output.split(/\r?\n/)) {
    const located = /^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(line);
    if (located) {
      out.push({ file: located[1], line: Number(located[2]), code: located[3], text: located[4] });
      continue;
    }
    const general = /^error (TS\d+): (.*)$/.exec(line.trim());
    if (general) out.push({ code: general[1], text: general[2] });
  }
  return out;
}

/**
 * JSON with comments and trailing commas, as tsconfig allows.
 * @param {string} text
 * @returns {unknown}
 */
export function parseJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; ) {
    const [kept, next] = jsoncToken(text, i);
    out += kept;
    i = next;
  }
  return parseJson(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** @typedef {[kept: string, next: number]} Token the text to keep, and the index after the token */

/**
 * The token at `i`: a string, a comment, or one other character.
 * @param {string} text
 * @param {number} i
 * @returns {Token}
 */
function jsoncToken(text, i) {
  if (text[i] === '"') return stringToken(text, i);
  if (text.startsWith('//', i)) return lineComment(text, i);
  if (text.startsWith('/*', i)) return blockComment(text, i);
  return [text[i], i + 1];
}

/**
 * A string, kept whole: a backslash escapes the next character, so `\"` does not end it.
 * @param {string} text
 * @param {number} start the opening quote
 * @returns {Token}
 */
function stringToken(text, start) {
  let i = start + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
  return [text.slice(start, i + 1), i + 1];
}

/**
 * A line comment, dropped up to and including its newline; the newline is kept.
 * @param {string} text
 * @param {number} start
 * @returns {Token}
 */
function lineComment(text, start) {
  const end = text.indexOf('\n', start);
  return ['\n', end < 0 ? text.length : end + 1];
}

/**
 * A block comment, dropped. One that is never closed drops the rest of the text.
 * @param {string} text
 * @param {number} start
 * @returns {Token}
 */
function blockComment(text, start) {
  const end = text.indexOf('*/', start + 2);
  return ['', end < 0 ? text.length : end + 2];
}
