/**
 * Match a repo-relative path against a glob: `**` spans folders, `*` and `?` stay inside one. A
 * pattern without wildcards also matches everything under it as a folder.
 * @param {string} glob
 * @param {string} path forward slashes
 */
export function globMatch(glob, path) {
  const g = glob.replace(/\/+$/, '');
  if (!/[*?]/.test(g)) return path === g || path.startsWith(`${g}/`);
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`).test(path);
}

/**
 * Match a path against an ordered list of globs, gitignore-style: an entry starting with `!`
 * excludes what it matches, and the last entry that matches the path decides. A list that starts
 * with an exclusion is read as if it began with `**`: a lone exclusion keeps everything else.
 * @param {string[]} globs
 * @param {string} path forward slashes
 */
export function globListMatch(globs, path) {
  return listMatch(globs, path, impliedAll(globs));
}

/**
 * What each exclusion in a criticalPaths list does to these files: how many it matches, and how
 * many it excludes. A file excluded in the end counts once, for the last exclusion that matches
 * it, when an entry before that one includes it (a list that starts with an exclusion includes
 * everything). In list order.
 * @param {string[]} globs
 * @param {string[]} files forward slashes
 * @returns {{ glob: string, matched: number, excluded: number }[]}
 */
export function exclusionEffects(globs, files) {
  const all = impliedAll(globs);
  return globs.flatMap((g, i) => {
    if (!g.startsWith('!')) return [];
    const hits = files.filter((f) => globMatch(unbang(g), f));
    const includedBefore = (/** @type {string} */ f) => all || globs.slice(0, i).some((e) => !e.startsWith('!') && globMatch(e, f));
    const matchedLater = (/** @type {string} */ f) => globs.slice(i + 1).some((e) => globMatch(unbang(e), f));
    return [{ glob: g, matched: hits.length, excluded: hits.filter((f) => includedBefore(f) && !matchedLater(f)).length }];
  });
}

/** @param {string[]} globs */
const impliedAll = (globs) => globs[0]?.startsWith('!') ?? false;

/** @param {string} glob */
const unbang = (glob) => (glob.startsWith('!') ? glob.slice(1) : glob);

/** @param {string[]} globs @param {string} path @param {boolean} matched before the first entry */
function listMatch(globs, path, matched) {
  for (const g of globs) {
    if (globMatch(unbang(g), path)) matched = !g.startsWith('!');
  }
  return matched;
}

/**
 * Whether a file is a stack path or under it. Stack paths are literal (the schema refuses
 * wildcards and second spellings), so this is no glob: `.` is the repo root, otherwise an exact
 * match or a descendant. Stack membership is decided with it, so the checks share one rule.
 * @param {string} path repo-relative, as `$defs/literalPaths` allows
 * @param {string} file repo-relative, forward slashes
 */
export function underPath(path, file) {
  return path === '.' || file === path || file.startsWith(`${path}/`);
}
