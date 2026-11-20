import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { errorMessage } from '../exec.mjs';
import { isObject, parseJson } from '../json.mjs';
import { toolStep } from '../tool-step.mjs';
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
      (pkg, tool) => toolStep(ctx, () => packageTsc(pkg, tool), (step) => checkPackage(ctx, pkg, step)),
      (tools) => `typescript ${[...new Set(tools.map((t) => t.version))].join(', ')}`,
    ),
};

/**
 * The package's tsc, as the tool step takes it.
 * @param {import('./ts-packages.mjs').TsPackage} pkg @param {{ command: string[], version: string }} tool
 * @returns {import('../tool-step.mjs').ResolvedTool}
 */
const packageTsc = (pkg, tool) => ({ label: `${pkg.path}: tsc`, command: tool.command, toolVersion: `typescript ${tool.version}` });

/**
 * Type-checks the package's projects: a project without strict, or a type error, is a finding.
 * tsc has no report; its exit codes are read here, against the diagnostics it printed.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {import('./ts-packages.mjs').TsPackage} pkg
 * @param {import('../tool-step.mjs').ToolStep} step
 * @returns {Promise<import('../run.mjs').Outcome>}
 */
async function checkPackage(ctx, pkg, step) {
  const projects = packageProjects(ctx, pkg, step);
  /** @type {import('../run.mjs').Finding[]} */
  const findings = [];
  for (const project of projects) findings.push(...(await checkProject(step, pkg, project)));
  return { status: findings.length ? 'FAIL' : 'PASS', findings, details: { package: pkg.path, projects } };
}

/**
 * The projects to check: `checks.tsc.projects`, else the package's default ones; a tsconfig that
 * names none ends the check with ERROR.
 * @param {import('../run.mjs').CheckContext} ctx @param {import('./ts-packages.mjs').TsPackage} pkg
 * @param {import('../tool-step.mjs').ToolStep} step
 * @returns {string[]}
 */
function packageProjects(ctx, pkg, step) {
  try {
    return ctx.config.checks.tsc.projects ?? defaultProjects(pkg.dir);
  } catch (e) {
    return step.fail(`${pkg.path}: ${errorMessage(e)}`);
  }
}

/**
 * The findings of one project: strict missing, and its type errors. tsc's exit code and its
 * diagnostics must agree, and an option or project error means it checked no code: both end the
 * check with ERROR.
 * @param {import('../tool-step.mjs').ToolStep} step @param {import('./ts-packages.mjs').TsPackage} pkg
 * @param {string} project
 * @returns {Promise<import('../run.mjs').Finding[]>}
 */
async function checkProject(step, pkg, project) {
  const where = `${pkg.path}/${project}`;
  const strict = (await isStrict(step, pkg, project, where)) ? [] : [{ file: inRepo(pkg, project), message: 'strict is not enabled (the recipe requires strict: true)' }];
  const run = await step.exec(['--noEmit', '--pretty', 'false', '-p', project], { cwd: pkg.dir });
  const diagnostics = parseDiagnostics(`${run.stdout}\n${run.stderr}`);
  // TS5xxx/TS6xxx are option and project errors: tsc did not check the code.
  const broken = diagnostics.filter((d) => /^TS[56]\d{3}$/.test(d.code));
  if (broken.length > 0) step.fail(`${where}: ${broken.map((d) => `${d.code}: ${d.text}`).join('; ')}`);
  if ((run.exitCode === 0) !== (diagnostics.length === 0)) {
    step.fail(`${where}: tsc exited ${run.exitCode} with ${diagnostics.length} diagnostic(s): ${step.quote(run)}`);
  }
  return [...strict, ...diagnostics.map((d) => ({ ...(d.file ? { file: inRepo(pkg, d.file), line: d.line } : {}), message: `${d.code}: ${d.text}` }))];
}

/**
 * Whether the project resolves to strict: true, as the recipe requires. --showConfig resolves
 * `extends`; output that is not JSON ends the check with ERROR.
 * @param {import('../tool-step.mjs').ToolStep} step @param {import('./ts-packages.mjs').TsPackage} pkg
 * @param {string} project @param {string} where the project as an ERROR names it
 */
async function isStrict(step, pkg, project, where) {
  const shown = await step.exec(['--showConfig', '-p', project], { cwd: pkg.dir });
  let resolved;
  try {
    resolved = parseJson(shown.stdout);
  } catch {
    step.fail(`${where}: tsc --showConfig exited ${shown.exitCode}: ${step.quote(shown)}`);
  }
  const options = isObject(resolved) ? resolved.compilerOptions : undefined;
  return isObject(options) && options.strict === true;
}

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
 * A line comment, dropped up to its newline, which is kept.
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
