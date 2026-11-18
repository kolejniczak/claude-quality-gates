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
import { isNumber, isObject, nullable, optional } from '../json.mjs';

/**
 * The typescript-estree AST, as types only: the parser is the target repo's, loaded at run time.
 * @typedef {import('@typescript-eslint/types').TSESTree.Node} Node
 * @typedef {import('@typescript-eslint/types').TSESTree.FunctionDeclaration
 *   | import('@typescript-eslint/types').TSESTree.FunctionExpression
 *   | import('@typescript-eslint/types').TSESTree.ArrowFunctionExpression} Fn
 * @typedef {import('@typescript-eslint/types').TSESTree.ClassDeclaration | import('@typescript-eslint/types').TSESTree.ClassExpression} Class
 * @typedef {import('@typescript-eslint/types').TSESTree.MethodDefinition
 *   | import('@typescript-eslint/types').TSESTree.Property
 *   | import('@typescript-eslint/types').TSESTree.PropertyDefinition} Member
 */

/**
 * The part of Istanbul's file coverage the check reads. Source-mapped end columns can be null.
 * @typedef {{ line: number, column?: number | null }} Pos
 * @typedef {{ start: Pos, end: Pos }} Loc
 * @typedef {{
 *   statementMap: Record<string, Loc>, s: Record<string, number | undefined>,
 *   fnMap: Record<string, { name: string, decl?: Loc, loc: Loc }>, f: Record<string, number | undefined>,
 * }} FileCoverage
 * @typedef {{
 *   name: string, startLine: number, endLine: number, complexity: number, statements: number,
 *   covered: number, coverage: number, crap: number, changed: boolean,
 * }} ScoredFunction
 * @typedef {{
 *   status: 'PASS' | 'FAIL' | 'ERROR', error?: string, functions: ScoredFunction[],
 *   findings: { file: string, line: number, function: string, crap: number, message: string }[],
 *   synthetic: { line: number, reason: string }[],
 * }} TsCrapResult
 * @typedef {{ node: Fn, owner: Fn | Member | import('@typescript-eslint/types').TSESTree.VariableDeclarator, name: string, start: Pos, end: Pos, ownerStart: Pos, ownerEnd: Pos, complexity: number, fns: string[], statements: string[] }} Unit
 */

const FUNCTION = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const DECISION = new Set([
  'IfStatement', 'ConditionalExpression', 'ForStatement', 'ForInStatement', 'ForOfStatement',
  'WhileStatement', 'DoWhileStatement', 'CatchClause', 'LogicalExpression', 'AssignmentPattern',
]);
const CLASS = new Set(['ClassDeclaration', 'ClassExpression']);
/** Keys that hold a node's position or its parent, not its children. */
const NOT_CHILDREN = new Set(['parent', 'loc', 'range']);

/**
 * Scores one file in five phases: check the input, collect the units, map Istanbul's functions
 * to them, assign Istanbul's statements to them, and score each unit. The first mapping error
 * stops it.
 * @param {{
 *   file: string, source: string, coverage: unknown,
 *   parse: (code: string, options: object) => unknown,
 *   changes: 'all' | number[], limit: number,
 * }} input
 * @returns {TsCrapResult}
 */
export function scoreTsCrap({ file, source, coverage: rawCoverage, parse, changes, limit }) {
  /**
   * An ERROR result keeps what the phases before the error had listed.
   * @param {string} message @param {Partial<Pick<TsCrapResult, 'functions' | 'findings' | 'synthetic'>>} [listed]
   * @returns {TsCrapResult}
   */
  const mappingError = (message, listed) => ({ status: 'ERROR', functions: [], findings: [], synthetic: [], ...listed, error: `${file}: ${message}` });
  const input = checkedInput(file, source, rawCoverage, parse);
  if (typeof input === 'string') return mappingError(input);
  const { units, classes } = collectUnits(input.ast, source);
  const { synthetic, error: unmapped } = mapFunctions(input.coverage.fnMap, units, classes);
  if (unmapped) return mappingError(unmapped, { synthetic });
  const straddle = assignStatements(input.coverage.statementMap, units);
  if (straddle) return mappingError(straddle, { synthetic });
  const { functions, findings, error: unscored } = scoreUnits(units, input.coverage, { file, changes, limit });
  if (unscored) return mappingError(unscored, { functions, findings, synthetic });
  return { status: findings.length ? 'FAIL' : 'PASS', functions, findings, synthetic };
}

/**
 * Phase 1: the file's coverage, checked, and its syntax tree, with every node located.
 * @param {string} file @param {string} source @param {unknown} rawCoverage
 * @param {(code: string, options: object) => unknown} parse
 * @returns {{ coverage: FileCoverage, ast: Node } | string} the input, or the mapping error
 */
function checkedInput(file, source, rawCoverage, parse) {
  if (!rawCoverage) return 'no Istanbul coverage for this file; was it excluded from coverage, or not under test?';
  const coverage = readCoverage(rawCoverage);
  if (typeof coverage === 'string') return `malformed Istanbul coverage: ${coverage}`;
  const ast = locatedTree(file, source, parse);
  return typeof ast === 'string' ? ast : { coverage, ast };
}

/**
 * The parsed source, checked once for the whole tree: everything after reads each node's loc and range.
 * @param {string} file @param {string} source @param {(code: string, options: object) => unknown} parse
 * @returns {Node | string} the tree, or the mapping error
 */
function locatedTree(file, source, parse) {
  let ast;
  try {
    ast = parse(source, { loc: true, range: true, jsx: /\.[cm]?[jt]sx$/.test(file) });
  } catch (e) {
    return `cannot be parsed: ${errorMessage(e)}`;
  }
  if (!isNode(ast)) return 'the parser returned no syntax tree';
  const unlocated = findUnlocated(ast);
  return unlocated ? `the parser returned a ${unlocated.type} node without loc or range` : ast;
}

/**
 * Phase 2: every function with a body, as a unit, in source order; and every class.
 * @param {Node} ast @param {string} source
 */
function collectUnits(ast, source) {
  /** @type {Unit[]} */
  const units = [];
  /** @type {Class[]} */
  const classes = [];
  walk(ast, [], (node, parents) => {
    if (isClass(node)) classes.push(node);
    if (isFunction(node) && node.body) units.push(unitOf(node, parents, units, source));
  });
  return { units, classes };
}

/**
 * A function as a unit, named after its owner and, when nested, after the unit around it.
 * @param {Fn} node @param {Node[]} parents @param {Unit[]} units the units collected so far @param {string} source
 * @returns {Unit}
 */
function unitOf(node, parents, units, source) {
  const owner = ownerOf(node, parents.at(-1));
  const enclosing = [...parents].reverse().find((p) => isFunction(p) && p.body);
  const outerUnit = enclosing && units.find((u) => u.node === enclosing);
  const own = nameOf(node, owner, parents, source);
  return {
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
  };
}

/**
 * Where Istanbul records a function's declaration: at the key of a method or class property,
 * and, for `const f = () => …` under Vite 8's oxc transform, at the variable's name. Elsewhere
 * at the function itself.
 * @param {Fn} fn @param {Node | undefined} parent
 * @returns {Unit['owner']}
 */
function ownerOf(fn, parent) {
  if (!parent) return fn;
  if (isMember(parent)) return parent.value === fn ? parent : fn;
  return is(parent, 'VariableDeclarator') && parent.init === fn ? parent : fn;
}

/**
 * Phase 3: each Istanbul function goes to the innermost unit whose owner contains its
 * declaration. A synthetic constructor is listed instead; anything else unmatched is an error.
 * @param {FileCoverage['fnMap']} fnMap @param {Unit[]} units @param {Class[]} classes
 * @returns {{ synthetic: TsCrapResult['synthetic'], error?: string }} the synthetic constructors listed, up to any error
 */
function mapFunctions(fnMap, units, classes) {
  /** @type {TsCrapResult['synthetic']} */
  const synthetic = [];
  for (const [id, fn] of Object.entries(fnMap)) {
    const at = fn.decl?.start ?? fn.loc.start;
    const unit = innermost(units.filter((u) => within(at, u.ownerStart, u.ownerEnd)), (u) => [u.ownerStart, u.ownerEnd]);
    if (unit) unit.fns.push(id);
    else if (isSyntheticConstructor(classes, at)) synthetic.push({ line: at.line, reason: 'class field initializers (no constructor in the source)' });
    else return { synthetic, error: `Istanbul function "${fn.name}" at ${at.line}:${at.column} matches no function in the source; is the coverage stale?` };
  }
  return { synthetic };
}

/**
 * Istanbul's function at `at` is the constructor a transform writes for class field
 * initializers: a class starts there and has no constructor in the source.
 * @param {Class[]} classes @param {Pos} at
 */
function isSyntheticConstructor(classes, at) {
  const cls = classes.find((c) => same(c.loc.start, at));
  return cls !== undefined && !cls.body.body.some((m) => is(m, 'MethodDefinition') && m.kind === 'constructor');
}

/**
 * Phase 4: each Istanbul statement goes to the innermost unit that contains its start.
 * @param {FileCoverage['statementMap']} statementMap @param {Unit[]} units
 * @returns {string | undefined} the mapping error for a statement that straddles a function boundary
 */
function assignStatements(statementMap, units) {
  for (const [id, st] of Object.entries(statementMap)) {
    // A statement that spans a whole function (`const f = () => …`) runs in the enclosing scope.
    const owners = units.filter((u) => within(st.start, u.start, u.end) && !spans(st, u));
    const unit = innermost(owners, (u) => [u.start, u.end]);
    if (straddles(st, unit, owners, units)) {
      return `statement at ${st.start.line}:${st.start.column}-${st.end.line}:${st.end.column} straddles a function boundary`;
    }
    unit?.statements.push(id);
  }
  return undefined;
}

/**
 * The statement ends after the last line of the unit it starts in, or starts before a unit it
 * neither belongs to nor spans and ends inside it.
 * @param {Loc} st @param {Unit | undefined} unit @param {Unit[]} owners @param {Unit[]} units
 */
function straddles(st, unit, owners, units) {
  const leaves = unit !== undefined && !endsWithin(st.end, unit.end);
  return leaves || units.some((u) => !owners.includes(u) && !spans(st, u) && before(st.start, u.start) && endsInside(st.end, u));
}

/**
 * Phase 5: each unit scored in source order, with a finding when it changed and is at or over
 * the limit.
 * @param {Unit[]} units @param {FileCoverage} coverage
 * @param {{ file: string, changes: 'all' | number[], limit: number }} options
 * @returns {Pick<TsCrapResult, 'functions' | 'findings'> & { error?: string }} what was scored, up to any error
 */
function scoreUnits(units, coverage, { file, changes, limit }) {
  /** @type {TsCrapResult['functions']} */
  const functions = [];
  /** @type {TsCrapResult['findings']} */
  const findings = [];
  for (const unit of units) {
    const error = mappingProblem(unit);
    if (error) return { functions, findings, error };
    const scored = scoreUnit(unit, coverage, changes);
    functions.push(scored);
    if (scored.changed && scored.crap >= limit) findings.push(findingFor(file, scored, limit));
  }
  return { functions, findings };
}

/** Why the unit cannot be scored: it needs exactly one Istanbul function. @param {Unit} unit */
function mappingProblem(unit) {
  const where = `${unit.name} (line ${unit.start.line})`;
  if (unit.fns.length === 0) return `${where}: no Istanbul function maps to it`;
  if (unit.fns.length > 1) return `${where}: ${unit.fns.length} Istanbul functions map to it`;
  return undefined;
}

/**
 * @param {Unit} unit @param {FileCoverage} coverage @param {'all' | number[]} changes
 * @returns {ScoredFunction}
 */
function scoreUnit(unit, coverage, changes) {
  const covered = unit.statements.filter((id) => (coverage.s[id] ?? 0) > 0).length;
  const total = unit.statements.length;
  const cov = total > 0 ? covered / total : calledAsCoverage(coverage.f[unit.fns[0]]);
  const crap = crapScore(unit.complexity, cov);
  const changed = changes === 'all' || changes.some((l) => l >= unit.start.line && l <= unit.end.line);
  return { name: unit.name, startLine: unit.start.line, endLine: unit.end.line, complexity: unit.complexity, statements: total, covered, coverage: cov, crap, changed };
}

/** A function with no statements is covered when Istanbul counted a call. @param {number | undefined} calls */
const calledAsCoverage = (calls) => ((calls ?? 0) > 0 ? 1 : 0);

/** @param {string} file @param {ScoredFunction} fn @param {number} limit */
function findingFor(file, fn, limit) {
  return {
    file,
    line: fn.startLine,
    function: fn.name,
    crap: fn.crap,
    message: `${fn.name}: CRAP ${displayScore(fn.crap)} >= ${limit} (complexity ${fn.complexity}, coverage ${Math.round(fn.coverage * 100)}%)`,
  };
}

/**
 * Istanbul's coverage for one file, checked: each statement and function location, and the hit
 * counts. Returns the coverage, or what is wrong with it.
 * @param {unknown} value
 * @returns {FileCoverage | string}
 */
export function readCoverage(value) {
  if (!isFileCoverage(value)) return 'no statementMap, s, fnMap or f';
  return statementError(value) ?? functionError(value) ?? countError(value) ?? /** @type {FileCoverage} */ (value);
}

/**
 * Istanbul's four maps, not yet checked inside.
 * @typedef {Record<'statementMap' | 's' | 'fnMap' | 'f', Record<string, unknown>>} RawCoverage
 */

/** Is file coverage: an object with the four maps. @param {unknown} v @returns {v is RawCoverage} */
const isFileCoverage = (v) => isObject(v) && [v.statementMap, v.s, v.fnMap, v.f].every(isObject);

/** Is a function entry: a name and a location, and a declaration location if any. @param {unknown} v */
const isFunctionEntry = (v) => isObject(v) && typeof v.name === 'string' && isLoc(v.loc) && optional(isLoc)(v.decl);

/**
 * The id of the first entry `check` rejects, in the map's order.
 * @param {Record<string, unknown>} map @param {(v: unknown) => boolean} check
 */
const firstFailing = (map, check) => Object.keys(map).find((id) => !check(map[id]));

/** @param {RawCoverage} cov @returns {string | undefined} */
function statementError(cov) {
  const id = firstFailing(cov.statementMap, isLoc);
  return id === undefined ? undefined : `statement ${id} has no start and end line`;
}

/** @param {RawCoverage} cov @returns {string | undefined} */
function functionError(cov) {
  const id = firstFailing(cov.fnMap, isFunctionEntry);
  return id === undefined ? undefined : `function ${id} has no name or location`;
}

/** The statement hit counts, then the function call counts. @param {RawCoverage} cov @returns {string | undefined} */
function countError(cov) {
  for (const key of /** @type {const} */ (['s', 'f'])) {
    const id = firstFailing(cov[key], isNumber);
    if (id !== undefined) return `${key}["${id}"] is not a count`;
  }
  return undefined;
}

/** @param {unknown} v @returns {v is Pos} */
const isPos = (v) => isObject(v) && typeof v.line === 'number' && optional(nullable(isNumber))(v.column);
/** @param {unknown} v @returns {v is Loc} */
const isLoc = (v) => isObject(v) && isPos(v.start) && isPos(v.end);

/**
 * The parser's `parse` from its module (ESM, or CommonJS under `default`), or undefined.
 * @param {unknown} mod
 * @returns {((code: string, options: object) => unknown) | undefined}
 */
export function parserFrom(mod) {
  if (!isObject(mod)) return undefined;
  const parse = mod.parse ?? (isObject(mod.default) ? mod.default.parse : undefined);
  return typeof parse === 'function' ? /** @type {(code: string, options: object) => unknown} */ (parse) : undefined;
}

/** An AST node: an object with a string `type`. @param {unknown} v @returns {v is Node} */
const isNode = (v) => isObject(v) && typeof v.type === 'string';
/**
 * The nodes whose `type` is the string T. `type` is the AST_NODE_TYPES enum, which exists here
 * only as a type, so nodes are compared by the enum's string value.
 * @template {string} T
 * @typedef {Node extends infer N ? N extends { type: infer K extends string } ? (`${K}` extends T ? N : never) : never : never} NodeOfType
 */
/**
 * @template {`${Node['type']}`} T
 * @param {Node} node @param {T} type @returns {node is NodeOfType<T>}
 */
const is = (node, type) => `${node.type}` === type;
/** @param {Node} node @returns {node is Fn} */
const isFunction = (node) => FUNCTION.has(node.type);
/** @param {Node} node @returns {node is Class} */
const isClass = (node) => CLASS.has(node.type);
/** A class or object member, whose value may be a function. @param {Node} node @returns {node is Member} */
const isMember = (node) => is(node, 'MethodDefinition') || is(node, 'Property') || is(node, 'PropertyDefinition');

/**
 * Visit every node with its ancestors.
 * @param {Node} node @param {Node[]} parents @param {(node: Node, parents: Node[]) => void} visit
 */
function walk(node, parents, visit) {
  visit(node, parents);
  const next = [...parents, node];
  for (const child of children(node)) walk(child, next, visit);
}

/**
 * The first node, depth first, whose loc is not a start and end position with numeric columns
 * or whose range is not two numbers; null when every node has both.
 * @param {Node} root
 * @returns {Node | null}
 */
function findUnlocated(root) {
  /** @type {Node | null} */
  let found = null;
  const located = (/** @type {Node} */ n) => {
    const { loc, range } = /** @type {{ loc: unknown, range: unknown }} */ (n);
    return isLoc(loc) && isNumber(loc.start.column) && isNumber(loc.end.column) && Array.isArray(range) && range.length === 2 && range.every(isNumber);
  };
  walk(root, [], (n) => {
    if (!found && !located(n)) found = n;
  });
  return found;
}

/** @param {Node} node @returns {Node[]} */
function children(node) {
  /** @type {Node[]} */
  const out = [];
  for (const [key, value] of Object.entries(node)) {
    if (NOT_CHILDREN.has(key)) continue;
    if (Array.isArray(value)) out.push(.../** @type {unknown[]} */ (value).filter(isNode));
    else if (isNode(value)) out.push(value);
  }
  return out;
}

/** Decision points in a function's own code (parameters and body, not nested functions). @param {Fn} fn */
function decisions(fn) {
  let n = 0;
  /** @param {Node} node */
  const visit = (node) => {
    if (node !== fn && isFunction(node)) return;
    if (isDecision(node)) n++;
    for (const child of children(node)) visit(child);
  };
  visit(fn);
  return n;
}

/**
 * Node types that are a decision point only in some forms: a case with a test (not `default`), a
 * logical assignment, and an optional member access or call.
 * @type {{ [T in `${Node['type']}`]?: (node: NodeOfType<T>) => boolean }}
 */
const DECIDES_WHEN = {
  SwitchCase: (node) => node.test !== null,
  AssignmentExpression: (node) => ['&&=', '||=', '??='].includes(node.operator),
  MemberExpression: (node) => node.optional,
  CallExpression: (node) => node.optional,
};

/** A decision point: always for the DECISION types, and for the others in DECIDES_WHEN's forms. @param {Node} node */
const isDecision = (node) => {
  const when = /** @type {((node: Node) => boolean) | undefined} */ (DECIDES_WHEN[`${node.type}`]);
  return DECISION.has(node.type) || when?.(node) === true;
};

/**
 * A function's own name, from the first rule that gives one: the class member or object property
 * it is the value of, its own name, the variable or assignment it is bound to, else its position.
 * @param {Fn} fn @param {Unit['owner']} owner @param {Node[]} parents @param {string} source
 * @returns {string}
 */
function nameOf(fn, owner, parents, source) {
  return memberName(owner, parents, source)
    ?? fn.id?.name
    ?? boundName(parents.at(-1), source)
    ?? `(anonymous ${fn.loc.start.line}:${fn.loc.start.column})`;
}

/**
 * A class member as `Class.key` (`(class)` when the class has no name), an object property as its key.
 * @param {Unit['owner']} owner @param {Node[]} parents @param {string} source
 * @returns {string | undefined}
 */
function memberName(owner, parents, source) {
  if (is(owner, 'MethodDefinition') || is(owner, 'PropertyDefinition')) {
    const cls = [...parents].reverse().find(isClass);
    return `${cls?.id?.name ?? '(class)'}.${keyName(owner.key, source)}`;
  }
  return is(owner, 'Property') ? keyName(owner.key, source) : undefined;
}

/**
 * The variable a function initialises, or the source of the target it is assigned to.
 * @param {Node | undefined} parent @param {string} source
 * @returns {string | undefined}
 */
function boundName(parent, source) {
  if (!parent) return undefined;
  if (is(parent, 'VariableDeclarator') && is(parent.id, 'Identifier')) return parent.id.name;
  return is(parent, 'AssignmentExpression') ? sourceOf(parent.left, source) : undefined;
}

/**
 * A member key as written: an identifier, a `#private` name, else the key's source.
 * @param {Node} key @param {string} source
 */
function keyName(key, source) {
  if (is(key, 'Identifier')) return key.name;
  if (is(key, 'PrivateIdentifier')) return `#${key.name}`;
  return sourceOf(key, source);
}

/** @param {Node} node @param {string} source */
const sourceOf = (node, source) => source.slice(node.range[0], node.range[1]);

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
