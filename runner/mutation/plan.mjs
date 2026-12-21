import { fileKind } from '../file-kinds.mjs';
import { globListMatch, globMatch, underPath } from '../glob.mjs';

/**
 * @typedef {{ kind: 'scope' } | { kind: 'all' } | { kind: 'path', path: string }} MutateTarget
 * @typedef {{
 *   stack: import('../file-kinds.mjs').Stack,
 *   stackPaths: string[],
 *   criticalPaths: string[],
 *   tracked: string[],
 *   changed: string[],
 *   target: MutateTarget,
 * }} PlanInput
 * @typedef {{ files: string[], widened: string | null, notMutated: string[] }} MutationPlan
 */

/**
 * Which source files to mutate for one stack (whole files; the tools take the list).
 * Critical means criticalPaths make it so, as globListMatch reads them.
 * - scope: changed critical source files. A changed test, dependency or config file widens to
 *   every critical source file, because it can change any mutant's outcome.
 * - all: every critical source file.
 * - path: every source file under that path; criticalPaths do not apply.
 * notMutated: the changed source files a scoped run leaves out because they are not critical,
 * widened or not, so the skip can be shown. Empty for all and path.
 * @param {PlanInput} input
 * @returns {MutationPlan}
 */
export function planMutation(input) {
  const { target, tracked } = input;
  if (target.kind === 'all') return { files: criticalSources(input, tracked), widened: null, notMutated: [] };
  if (target.kind === 'path') return { files: tracked.filter((f) => isSource(input, f) && globMatch(target.path, f)).sort(), widened: null, notMutated: [] };
  const widened = widenReason(input);
  const notMutated = input.changed.filter((f) => isSource(input, f) && !isCritical(input, f)).sort();
  return { files: criticalSources(input, widened === null ? input.changed : tracked), widened, notMutated };
}

/**
 * Why a scoped run widens to every critical source file: the first changed file that widens,
 * looking at the stack's own changes before those in folders above it. Null when none does.
 * @param {PlanInput} input
 */
function widenReason({ stack, stackPaths, changed }) {
  const inside = changed.filter((f) => inStack(stackPaths, f));
  const above = changed.filter((f) => !inStack(stackPaths, f) && isAboveStack(stackPaths, f));
  for (const f of [...inside, ...above]) {
    const kind = wideningKind(stack, stackPaths, f);
    if (kind !== null) return `${kind} file changed: ${f}`;
  }
  return null;
}

/**
 * The kind of a changed file that widens, or null when it does not: a dependency or config
 * file widens wherever it sits, a test file only inside the stack.
 * @param {import('../file-kinds.mjs').Stack} stack
 * @param {string[]} stackPaths
 * @param {string} f
 */
function wideningKind(stack, stackPaths, f) {
  const kind = fileKind(stack, f);
  return kind === 'dependency' || kind === 'config' || (kind === 'test' && inStack(stackPaths, f)) ? kind : null;
}

/**
 * A file in a folder above the stack (a root solution, tool manifest or Directory.Build.props)
 * applies to it as much as one inside it.
 * @param {string[]} stackPaths
 * @param {string} f
 */
function isAboveStack(stackPaths, f) {
  const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
  return stackPaths.some((p) => dir === '' || p === dir || p.startsWith(`${dir}/`));
}

/**
 * @param {PlanInput} input
 * @param {string[]} files
 */
function criticalSources(input, files) {
  return files.filter((f) => isSource(input, f) && isCritical(input, f)).sort();
}

/**
 * @param {PlanInput} input
 * @param {string} f
 */
const isCritical = ({ criticalPaths }, f) => globListMatch(criticalPaths, f);

/**
 * @param {PlanInput} input
 * @param {string} f
 */
function isSource({ stack, stackPaths }, f) {
  return inStack(stackPaths, f) && fileKind(stack, f) === 'source';
}

/**
 * @param {string[]} stackPaths
 * @param {string} f
 */
function inStack(stackPaths, f) {
  return stackPaths.some((p) => underPath(p, f));
}
