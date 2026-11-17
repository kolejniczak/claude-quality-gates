// TypeScript CRAP from typescript-estree and Istanbul. Pure: no I/O; the parser is passed in,
// because it comes from the target repo's node_modules, not from the runner.
//
// - Complexity: 1 + each decision point in the function's own code (nested functions are their
//   own units): if, ?:, case, for, for-in, for-of, while, do-while, catch, &&, ||, ??, &&=, ||=,
//   ??=, default parameter values and each optional-chain link (?.).
// - Coverage: Istanbul statements, each assigned to the innermost function whose range contains
//   its start. Coverage = covered / own statements; a function with no statements is covered when
//   Istanbul counted a call.
// - Mapping: every function must match exactly one Istanbul function (by the declaration
//   position Istanbul records) and every Istanbul function must match a source function. The one
//   exception is the synthetic constructor a transform writes for class field initializers when
//   the class has none; it is listed, not scored. Anything else that does not map is ERROR.
//
// Vitest's source maps place statement starts exactly but ends only roughly: the end column is
// often null or a few characters off. So a statement goes to a function by its start, and its end
// is checked by line only.

import { crapScore, displayScore } from './crap.mjs';
import { errorMessage } from '../exec.mjs';

/**
 * @typedef {{ line: number, column: number | null }} Pos
 * @typedef {{ start: Pos, end: Pos }} Loc
 * @typedef {{ statementMap: Record<string, Loc>, s: Record<string, number>, fnMap: Record<string, { name: string, decl: Loc, loc: Loc }>, f: Record<string, number> }} FileCoverage
 * @typedef {{
 *   name: string, startLine: number, endLine: number, complexity: number, statements: number,
 *   covered: number, coverage: number, crap: number, changed: boolean,
 * }} ScoredFunction
 * @typedef {{
 *   status: 'PASS' | 'FAIL' | 'ERROR', error?: string, functions: ScoredFunction[],
 *   findings: { file: string, line: number, function: string, crap: number, message: string }[],
 *   synthetic: { line: number, reason: string }[],
 * }} TsCrapResult
 * @typedef {{ node: any, owner: any, name: string, start: Pos, end: Pos, ownerStart: Pos, ownerEnd: Pos, complexity: number, fns: string[], statements: string[] }} Unit
 */

const FUNCTION = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const DECISION = new Set([
  'IfStatement', 'ConditionalExpression', 'ForStatement', 'ForInStatement', 'ForOfStatement',
  'WhileStatement', 'DoWhileStatement', 'CatchClause', 'LogicalExpression', 'AssignmentPattern',
]);
const CLASS = new Set(['ClassDeclaration', 'ClassExpression']);

/**
 * @param {{
 *   file: string, source: string, coverage: FileCoverage | undefined,
 *   parse: (code: string, options: object) => any,
 *   changes: 'all' | number[], limit: number,
 * }} input
 * @returns {TsCrapResult}
 */
export function scoreTsCrap({ file, source, coverage, parse, changes, limit }) {
  /** @type {TsCrapResult} */
  const out = { status: 'PASS', functions: [], findings: [], synthetic: [] };
  /** @param {string} message @returns {TsCrapResult} */
  const mappingError = (message) => ({ ...out, status: 'ERROR', error: `${file}: ${message}` });
  if (!coverage) return mappingError('no Istanbul coverage for this file; was it excluded from coverage, or not under test?');

  let ast;
  try {
    ast = parse(source, { loc: true, range: true, jsx: /\.[cm]?[jt]sx$/.test(file) });
  } catch (e) {
    return mappingError(`cannot be parsed: ${errorMessage(e)}`);
  }

  /** @type {Unit[]} */
  const units = [];
  /** @type {any[]} */
  const classes = [];
  walk(ast, [], (node, parents) => {
    if (CLASS.has(node.type)) classes.push(node);
    if (!FUNCTION.has(node.type) || !node.body) return;
    const parent = parents.at(-1);
    const owner = parent && ['MethodDefinition', 'Property', 'PropertyDefinition'].includes(parent.type) && parent.value === node ? parent : node;
    const enclosing = [...parents].reverse().find((p) => FUNCTION.has(p.type) && p.body);
    const outerUnit = enclosing && units.find((u) => u.node === enclosing);
    const own = nameOf(node, owner, parents, source);
    units.push({
      node,
      owner,
      name: outerUnit ? `${own} (in ${outerUnit.name.replace(/ \(in .*\)$/, '')})` : own,
      start: node.loc.start,
      end: node.loc.end,
      ownerStart: owner.loc.start,
      ownerEnd: owner.loc.end,
      complexity: 1 + decisions(node),
      fns: [],
      statements: [],
    });
  });

  for (const [id, fn] of Object.entries(coverage.fnMap)) {
    const at = fn.decl?.start ?? fn.loc.start;
    const unit = innermost(units.filter((u) => within(at, u.ownerStart, u.ownerEnd)), (u) => [u.ownerStart, u.ownerEnd]);
    if (unit) {
      unit.fns.push(id);
      continue;
    }
    const cls = classes.find((c) => same(c.loc.start, at));
    if (cls && !cls.body.body.some((/** @type {any} */ m) => m.type === 'MethodDefinition' && m.kind === 'constructor')) {
      out.synthetic.push({ line: at.line, reason: 'class field initializers (no constructor in the source)' });
      continue;
    }
    return mappingError(`Istanbul function "${fn.name}" at ${at.line}:${at.column} matches no function in the source; is the coverage stale?`);
  }

  for (const [id, st] of Object.entries(coverage.statementMap)) {
    // A statement that spans a whole function (`const f = () => …`) runs in the enclosing scope.
    const owners = units.filter((u) => within(st.start, u.start, u.end) && !spans(st, u));
    const unit = innermost(owners, (u) => [u.start, u.end]);
    const crossed = units.find((u) => !owners.includes(u) && !spans(st, u) && before(st.start, u.start) && endsInside(st.end, u));
    if ((unit && !endsWithin(st.end, unit.end)) || crossed) {
      return mappingError(`statement at ${st.start.line}:${st.start.column}-${st.end.line}:${st.end.column} straddles a function boundary`);
    }
    unit?.statements.push(id);
  }

  for (const unit of units) {
    const where = `${unit.name} (line ${unit.start.line})`;
    if (unit.fns.length === 0) return mappingError(`${where}: no Istanbul function maps to it`);
    if (unit.fns.length > 1) return mappingError(`${where}: ${unit.fns.length} Istanbul functions map to it`);
    const covered = unit.statements.filter((id) => (coverage.s[id] ?? 0) > 0).length;
    const total = unit.statements.length;
    const cov = total > 0 ? covered / total : (coverage.f[unit.fns[0]] ?? 0) > 0 ? 1 : 0;
    const crap = crapScore(unit.complexity, cov);
    const changed = changes === 'all' || changes.some((l) => l >= unit.start.line && l <= unit.end.line);
    out.functions.push({ name: unit.name, startLine: unit.start.line, endLine: unit.end.line, complexity: unit.complexity, statements: total, covered, coverage: cov, crap, changed });
    if (changed && crap >= limit) {
      out.findings.push({
        file,
        line: unit.start.line,
        function: unit.name,
        crap,
        message: `${unit.name}: CRAP ${displayScore(crap)} >= ${limit} (complexity ${unit.complexity}, coverage ${Math.round(cov * 100)}%)`,
      });
    }
  }
  return { ...out, status: out.findings.length ? 'FAIL' : 'PASS' };
}

/**
 * Visit every node with its ancestors.
 * @param {any} node @param {any[]} parents @param {(node: any, parents: any[]) => void} visit
 */
function walk(node, parents, visit) {
  visit(node, parents);
  const next = [...parents, node];
  for (const child of children(node)) walk(child, next, visit);
}

/** @param {any} node @returns {any[]} */
function children(node) {
  /** @type {any[]} */
  const out = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue;
    if (Array.isArray(value)) out.push(...value.filter((v) => v && typeof v.type === 'string'));
    else if (value && typeof value.type === 'string') out.push(value);
  }
  return out;
}

/** Decision points in a function's own code (parameters and body, not nested functions). @param {any} fn */
function decisions(fn) {
  let n = 0;
  /** @param {any} node */
  const visit = (node) => {
    if (node !== fn && FUNCTION.has(node.type)) return;
    if (DECISION.has(node.type)) n++;
    else if (node.type === 'SwitchCase' && node.test) n++;
    else if (node.type === 'AssignmentExpression' && ['&&=', '||=', '??='].includes(node.operator)) n++;
    else if ((node.type === 'MemberExpression' || node.type === 'CallExpression') && node.optional) n++;
    for (const child of children(node)) visit(child);
  };
  visit(fn);
  return n;
}

/** @param {any} fn @param {any} owner @param {any[]} parents @param {string} source */
function nameOf(fn, owner, parents, source) {
  const key = (/** @type {any} */ k) => (k.type === 'Identifier' ? k.name : k.type === 'PrivateIdentifier' ? `#${k.name}` : source.slice(k.range[0], k.range[1]));
  if (owner.type === 'MethodDefinition' || owner.type === 'PropertyDefinition') {
    const cls = [...parents].reverse().find((p) => CLASS.has(p.type));
    return `${cls?.id?.name ?? '(class)'}.${key(owner.key)}`;
  }
  if (owner.type === 'Property') return key(owner.key);
  if (fn.id) return fn.id.name;
  const parent = parents.at(-1);
  if (parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier') return parent.id.name;
  if (parent?.type === 'AssignmentExpression') return source.slice(parent.left.range[0], parent.left.range[1]);
  return `(anonymous ${fn.loc.start.line}:${fn.loc.start.column})`;
}

/** @param {Pos} a @param {Pos} b a strictly before b */
const before = (a, b) => a.line < b.line || (a.line === b.line && (a.column ?? Infinity) < (b.column ?? Infinity));
/** @param {Pos} a @param {Pos} b */
const same = (a, b) => a.line === b.line && a.column === b.column;
/** @param {Pos} p @param {Pos} start @param {Pos} end start <= p < end */
const within = (p, start, end) => !before(p, start) && before(p, end);
/** The statement ends by the unit's last line. @param {Pos} end @param {Pos} unitEnd */
const endsWithin = (end, unitEnd) => end.line <= unitEnd.line;
/** The end falls on a line strictly inside u, so a statement from outside cuts into it. @param {Pos} end @param {Unit} u */
const endsInside = (end, u) => end.line > u.start.line && end.line < u.end.line;

/** The statement covers all of u: it starts at or before u and ends on or after u's last line. @param {Loc} st @param {Unit} u */
const spans = (st, u) => !before(u.start, st.start) && st.end.line >= u.end.line;

/**
 * The candidate with the narrowest range.
 * @param {Unit[]} candidates @param {(u: Unit) => [Pos, Pos]} range
 */
function innermost(candidates, range) {
  return candidates.reduce((/** @type {Unit | undefined} */ best, u) => {
    if (!best) return u;
    const [s, e] = range(u);
    const [bs, be] = range(best);
    return before(bs, s) || (same(bs, s) && before(e, be)) ? u : best;
  }, undefined);
}
