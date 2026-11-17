import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tail } from '../exec.mjs';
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
          return { status: 'ERROR', error: `${pkg.path}: ${e instanceof Error ? e.message : e}` };
        }
        /** @type {import('../run.mjs').Finding[]} */
        const findings = [];
        for (const project of projects) {
          // The recipe requires strict: true. --showConfig resolves `extends`.
          const shown = await ctx.exec(tool.command, ['--showConfig', '-p', project], { cwd: pkg.dir });
          let resolved;
          try {
            resolved = JSON.parse(shown.stdout);
          } catch {
            return { status: 'ERROR', error: `${pkg.path}/${project}: tsc --showConfig exited ${shown.exitCode}: ${tail(shown.stdout + shown.stderr)}` };
          }
          if (resolved?.compilerOptions?.strict !== true) {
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
  const solution = Array.isArray(config.files) && config.files.length === 0 && !config.include;
  if (!solution) return ['tsconfig.json'];
  const refs = (config.references ?? []).map((/** @type {{ path: string }} */ r) => {
    const p = join(pkgDir, r.path);
    return existsSync(p) && statSync(p).isDirectory() ? `${r.path.replace(/\/$/, '')}/tsconfig.json` : r.path;
  });
  if (refs.length === 0) throw new Error('tsconfig.json lists no files and references no projects, so tsc would check nothing');
  return refs.map((/** @type {string} */ r) => r.replace(/^\.\//, ''));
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

/** JSON with comments and trailing commas, as tsconfig allows. @param {string} text */
export function parseJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      out += text.slice(start, i + 1);
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}
