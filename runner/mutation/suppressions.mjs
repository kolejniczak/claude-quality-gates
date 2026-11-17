// Stryker suppression comments. Each must name the mutators it disables and give a reason:
//   Stryker.NET  // Stryker disable once <Mutator> : <reason>   (next syntax node, maybe a block)
//   StrykerJS    // Stryker disable next-line <Mutator>: <reason>
// A missing mutator or reason, a blanket `all`, or an unknown mutator name is a problem. An
// unknown name matters most in Stryker.NET, which reads it as Statement without failing.

const MUTATORS = {
  dotnet: [
    'Statement', 'Arithmetic', 'Block', 'Equality', 'Boolean', 'Logical', 'Assignment', 'Unary', 'Update', 'Checked',
    'Linq', 'String', 'Bitwise', 'Initializer', 'Regex', 'NullCoalescing', 'Math', 'StringMethod', 'Conditional',
    'CollectionExpression',
  ],
  typescript: [
    'ArithmeticOperator', 'ArrayDeclaration', 'ArrowFunction', 'AssignmentOperator', 'BlockStatement', 'BooleanLiteral',
    'ConditionalExpression', 'EqualityOperator', 'LogicalOperator', 'MethodExpression', 'ObjectLiteral', 'OptionalChaining',
    'Regex', 'StringLiteral', 'UnaryOperator', 'UpdateOperator',
  ],
};
const SYNTAX = {
  dotnet: '// Stryker disable once <Mutator> : <reason>',
  typescript: '// Stryker disable next-line <Mutator>: <reason>',
};
const SCOPE = { dotnet: /^once\b/i, typescript: /^next-line\b/i };

/**
 * @typedef {{ file: string, line: number, mutators: string[], reason: string, isNew: boolean }} Suppression
 * @typedef {{ file: string, line: number, message: string }} SuppressionProblem
 */

/**
 * @param {{ file: string, text: string, stack: import('../file-kinds.mjs').Stack, changed: 'all' | number[] }} input
 * @returns {{ suppressions: Suppression[], problems: SuppressionProblem[] }}
 */
export function auditSuppressions({ file, text, stack, changed }) {
  /** @type {Suppression[]} */
  const suppressions = [];
  /** @type {SuppressionProblem[]} */
  const problems = [];
  const known = new Map(MUTATORS[stack].map((m) => [m.toLowerCase(), m]));
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const m = /(?:\/\/|\/\*)\s*Stryker\s+disable\b(.*)$/i.exec(raw);
    if (!m) continue;
    const line = i + 1;
    const problem = (/** @type {string} */ message) => problems.push({ file, line, message });
    const body = m[1].replace(/\*\/\s*$/, '').trim().replace(SCOPE[stack], '').trim();
    const colon = body.indexOf(':');
    const names = (colon < 0 ? body : body.slice(0, colon)).split(/[\s,]+/).filter(Boolean);
    const reason = colon < 0 ? '' : body.slice(colon + 1).trim();
    if (names.length === 0) problem('Stryker suppression names no mutator');
    else if (names.some((n) => n.toLowerCase() === 'all')) problem('Stryker suppression disables all mutators; name the ones that cannot be killed');
    else if (names.some((n) => !known.has(n.toLowerCase()))) {
      problem(`Stryker suppression names an unknown mutator: ${names.filter((n) => !known.has(n.toLowerCase())).join(', ')}`);
    } else if (!reason) problem(`Stryker suppression gives no reason (${SYNTAX[stack]})`);
    else {
      suppressions.push({
        file,
        line,
        mutators: names.map((n) => /** @type {string} */ (known.get(n.toLowerCase()))),
        reason,
        isNew: changed === 'all' || changed.includes(line),
      });
    }
  }
  return { suppressions, problems };
}
