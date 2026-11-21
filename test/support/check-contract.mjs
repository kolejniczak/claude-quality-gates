// The scanner behind test/check-contract.test.mjs: finds the pieces of the old tool protocol in a
// check's source, on its syntax tree (so a comment or a string that mentions them does not count).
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
  ['a tail( call', (n) => ts.isCallExpression(n) && isIdentifier(n.expression, 'tail')],
  ['a try around a report read', (n) => isReportRead(n) && insideTryBlock(n)],
  ['a value-or-Outcome union', (n) => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword && ts.isStringLiteral(n.left) && OUTCOME_KEYS.has(n.left.text)],
  ['ctx.exec called in a check', (n) => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'exec' && isIdentifier(n.expression.expression, 'ctx')],
];

/** @param {ts.Node} node @param {string} name */
const isIdentifier = (node, name) => ts.isIdentifier(node) && node.text === name;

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
