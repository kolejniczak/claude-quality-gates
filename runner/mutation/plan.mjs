import { fileKind } from '../file-kinds.mjs';
import { globMatch } from '../glob.mjs';

/**
 * @typedef {{ kind: 'scope' } | { kind: 'all' } | { kind: 'path', path: string }} MutateTarget
 */

/**
 * Which source files to mutate for one stack (whole files; the tools take the list).
 * - scope: changed source files under the critical paths. A changed test, dependency or config
 *   file widens to every critical source file, because it can change any mutant's outcome.
 * - all: every source file under the critical paths.
 * - path: every source file under that path.
 * @param {{
 *   stack: import('../file-kinds.mjs').Stack,
 *   stackPaths: string[],
 *   criticalPaths: string[],
 *   tracked: string[],
 *   changed: string[],
 *   target: MutateTarget,
 * }} input
 * @returns {{ files: string[], widened: string | null }}
 */
export function planMutation({ stack, stackPaths, criticalPaths, tracked, changed, target }) {
  const inStack = (/** @type {string} */ f) => stackPaths.some((p) => p === '.' || globMatch(p, f));
  const critical = (/** @type {string} */ f) => criticalPaths.some((g) => globMatch(g, f));
  const source = (/** @type {string} */ f) => inStack(f) && fileKind(stack, f) === 'source';
  const allCritical = () => tracked.filter((f) => source(f) && critical(f)).sort();

  if (target.kind === 'all') return { files: allCritical(), widened: null };
  if (target.kind === 'path') return { files: tracked.filter((f) => source(f) && globMatch(target.path, f)).sort(), widened: null };

  // A dependency or config file in a folder above the stack (a root solution, tool manifest or
  // Directory.Build.props) applies to it as much as one inside it.
  const above = (/** @type {string} */ f) => {
    const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
    return stackPaths.some((p) => dir === '' || p === dir || p.startsWith(`${dir}/`));
  };
  const stackChanges = changed.filter(inStack);
  for (const f of [...stackChanges, ...changed.filter((f) => !inStack(f) && above(f))]) {
    const kind = fileKind(stack, f);
    const widens = kind === 'dependency' || kind === 'config' || (kind === 'test' && inStack(f));
    if (widens) return { files: allCritical(), widened: `${kind} file changed: ${f}` };
  }
  return { files: stackChanges.filter((f) => source(f) && critical(f)).sort(), widened: null };
}
