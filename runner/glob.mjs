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
