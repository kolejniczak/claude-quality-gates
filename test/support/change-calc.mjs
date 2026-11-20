/**
 * Branch `feature` off main with line `n` of Calc.cs changed and committed.
 * @param {import('./gate-repo.mjs').GateRepo} repo @param {number} n
 */
export function changeCalcLine(repo, n) {
  repo.git('checkout', '-q', '-b', 'feature');
  const text = Array.from({ length: 80 }, (_, i) => (i === n - 1 ? '// changed' : `// ${i + 1}`)).join('\n') + '\n';
  repo.write('app/src/Demo.Core/Calc.cs', text);
  repo.commitAll(`change line ${n}`);
}
