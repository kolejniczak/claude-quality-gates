// The scanner behind test/check-contract.test.mjs: finds the pieces of the old tool protocol in a
// check's source, on its syntax tree (so a comment or a string that mentions them does not count).
// It reads names, not types: the check's context is a parameter named ctx, typed CheckContext in
// its JSDoc, or the first parameter of a check's run.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

/**
 * @typedef {{ file: string, within: string, pattern: string, text: string }} Breach one piece of the
 *   old protocol: the module, the function it is in, what it is and its code
 * @typedef {{ file: string, within: string, text: string, reason: string }} Exemption a breach a
 *   check may keep, and why
 */

// The fields an `in` test reads when it tells a value from an Outcome (or a `{ outcome }` wrapper).
const OUTCOME_KEYS = new Set(['status', 'outcome', 'error', 'skipReason']);

/** @type {[pattern: string, test: (node: ts.Node) => boolean][]} */
const PATTERNS = [
  ['a base spread', (n) => (ts.isSpreadAssignment(n) || ts.isSpreadElement(n)) && isIdentifier(n.expression, 'base')],
  ['a tail( call', (n) => ts.isCallExpression(n) && callsTail(n.expression)],
  ['a try around a report read', (n) => isReportRead(n) && insideTryBlock(n)],
  ['a value-or-Outcome union', (n) => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword && OUTCOME_KEYS.has(keyOf(n.left) ?? '')],
  ['exec taken from the context', (n) => takesExec(n)],
];

// The JSDoc types that name a check's context.
const CONTEXT_TYPE = /\b(?:CheckContext|ToolContext)\b/;

/** @param {ts.Node} node @param {string} name */
const isIdentifier = (node, name) => ts.isIdentifier(node) && node.text === name;

/**
 * The name a member access or a binding reads: `x.name`, `x['name']`, `{ name }`, `{ name: y }`.
 * @param {ts.Node} n
 */
function memberName(n) {
  if (ts.isPropertyAccessExpression(n)) return n.name.text;
  if (ts.isElementAccessExpression(n)) return ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : undefined;
  if (ts.isBindingElement(n)) return literalText(n.propertyName ?? n.name);
  return undefined;
}

/** The text of a string, a template without substitutions, or a plain name. @param {ts.Node} n */
const literalText = (n) => (ts.isStringLiteralLike(n) || ts.isIdentifier(n) ? n.text : undefined);

/** The key an `in` test reads: a literal, or a constant whose value is one. @param {ts.Expression} key */
function keyOf(key) {
  if (ts.isStringLiteralLike(key)) return key.text;
  if (!ts.isIdentifier(key)) return undefined;
  const value = constantValue(key);
  return value && ts.isStringLiteralLike(value) ? value.text : undefined;
}

/** The value of the variable `id` names, from the nearest block (or module) declaring it. @param {ts.Identifier} id */
function constantValue(id) {
  for (let n = id.parent; n; n = n.parent) {
    const found = declarationsIn(n).find((d) => isIdentifier(d.name, id.text));
    if (found) return found.initializer;
  }
  return undefined;
}

/** The variables a block or a module declares at its top. @param {ts.Node} n */
const declarationsIn = (n) =>
  ts.isBlock(n) || ts.isSourceFile(n) ? n.statements.filter(ts.isVariableStatement).flatMap((s) => [...s.declarationList.declarations]) : [];

/**
 * A callee that is tail: `tail`, a name tail is imported as, or a member named tail.
 * @param {ts.Expression} callee
 */
function callsTail(callee) {
  if (ts.isIdentifier(callee)) return callee.text === 'tail' || importedName(callee) === 'tail';
  return memberName(callee) === 'tail';
}

/** The name a local name is imported under (`import { tail as cut }`: cut is tail). @param {ts.Identifier} local */
function importedName(local) {
  const specifiers = local.getSourceFile().statements.filter(ts.isImportDeclaration).flatMap(namedImports);
  const specifier = specifiers.find((s) => s.name.text === local.text);
  return specifier?.propertyName?.getText();
}

/** @param {ts.ImportDeclaration} d */
const namedImports = (d) => {
  const bindings = d.importClause?.namedBindings;
  return bindings && ts.isNamedImports(bindings) ? [...bindings.elements] : [];
};

/**
 * exec taken from the check's context: called on it, read off it (to alias it), or destructured
 * from it. A call is one breach, not two.
 * @param {ts.Node} n
 */
function takesExec(n) {
  if (ts.isCallExpression(n)) return isContextExec(n.expression);
  if (ts.isBindingElement(n)) return memberName(n) === 'exec' && bindsContext(n.parent.parent);
  return isContextExec(n) && !isCallee(n);
}

/** `<context>.exec` or `<context>['exec']`. @param {ts.Node} n */
const isContextExec = (n) => (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && memberName(n) === 'exec' && isContext(n.expression);

/** @param {ts.Node} n */
const isCallee = (n) => ts.isCallExpression(n.parent) && n.parent.expression === n;

/** A destructuring of the context: a context parameter, or a variable set to the context. @param {ts.Node} n */
const bindsContext = (n) => isContextParameter(n) || (ts.isVariableDeclaration(n) && n.initializer !== undefined && isContext(n.initializer));

/** A name that is a context parameter of the function it is in. @param {ts.Node} n */
function isContext(n) {
  if (!ts.isIdentifier(n)) return false;
  for (let f = n.parent; f; f = f.parent) {
    const parameter = ts.isFunctionLike(f) ? f.parameters.find((p) => isIdentifier(p.name, n.text)) : undefined;
    if (parameter) return isContextParameter(parameter);
  }
  return n.text === 'ctx';
}

/** A parameter named ctx, typed as a context in its JSDoc, or the first of a check's run. @param {ts.Node} p */
function isContextParameter(p) {
  if (!ts.isParameter(p)) return false;
  if (isIdentifier(p.name, 'ctx') || CONTEXT_TYPE.test(ts.getJSDocType(p)?.getText() ?? '')) return true;
  return p.parent.parameters[0] === p && functionName(p.parent) === 'run';
}

/** A function's name, or the name of the variable or property that holds it. @param {ts.Node} f */
const functionName = (f) => declaredName(f) ?? declaredName(f.parent);

/** A call of a step's readReport. @param {ts.Node} n @returns {n is ts.CallExpression} */
const isReportRead = (n) => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'readReport';

/** The node sits in the block of a try (not in its catch or finally). @param {ts.Node} node */
function insideTryBlock(node) {
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isTryStatement(parent) && parent.tryBlock === child) return true;
  }
  return false;
}

/** The name of the function (or method, or property) a node is in; `(module)` at the top level. @param {ts.Node} node */
function enclosingName(node) {
  for (let n = node.parent; n; n = n.parent) {
    const name = declaredName(n);
    if (name) return name;
  }
  return '(module)';
}

/** @param {ts.Node} n */
function declaredName(n) {
  if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) return n.name?.getText();
  if (holdsFunction(n)) return n.name.getText();
  return undefined;
}

/**
 * A variable or a property whose value is a function (an arrow, say).
 * @param {ts.Node} n
 * @returns {n is ts.VariableDeclaration | ts.PropertyAssignment}
 */
function holdsFunction(n) {
  if (!ts.isVariableDeclaration(n) && !ts.isPropertyAssignment(n)) return false;
  return n.initializer !== undefined && ts.isFunctionLike(n.initializer);
}

/**
 * Every module (`.mjs`) under `dir`, subfolders included, by its path there with forward slashes.
 * @param {string} dir
 * @returns {Record<string, string>}
 */
export function moduleSources(dir) {
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.mjs'));
  return Object.fromEntries(files.map((f) => [f.replaceAll('\\', '/'), readFileSync(join(dir, f), 'utf8')]));
}

/**
 * Every breach of the contract in one module's source.
 * @param {string} file @param {string} source
 * @returns {Breach[]}
 */
export function contractBreaches(file, source) {
  const root = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  /** @type {Breach[]} */
  const breaches = [];
  /** @param {ts.Node} node */
  const visit = (node) => {
    for (const [pattern, test] of PATTERNS) {
      if (test(node)) breaches.push({ file, within: enclosingName(node), pattern, text: node.getText() });
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return breaches;
}

/**
 * The breaches in `sources` (module source by file name) that no exemption covers, and the
 * exemptions that cover none. Each exemption covers one breach with its file, function and code.
 * @param {Record<string, string>} sources @param {Exemption[]} exemptions
 * @returns {{ breaches: Breach[], stale: Exemption[] }}
 */
export function unexempted(sources, exemptions) {
  const open = [...exemptions];
  const breaches = Object.entries(sources)
    .flatMap(([file, source]) => contractBreaches(file, source))
    .filter((b) => {
      const i = open.findIndex((e) => e.file === b.file && e.within === b.within && e.text === b.text);
      if (i < 0) return true;
      open.splice(i, 1);
      return false;
    });
  return { breaches, stale: open };
}
