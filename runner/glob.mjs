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
 * Whether a file is a stack path or under it. Stack paths are literal (the schema refuses
 * wildcards and second spellings), so this is no glob: `.` is the repo root, otherwise an exact
 * match or a descendant. Stack membership is decided with it, so the checks share one rule.
 * @param {string} path repo-relative, as `$defs/literalPaths` allows
 * @param {string} file repo-relative, forward slashes
 */
export function underPath(path, file) {
  return path === '.' || file === path || file.startsWith(`${path}/`);
}
