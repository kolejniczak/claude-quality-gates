import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The project a repo-relative file belongs to: the nearest folder above it holding a .csproj.
 * @param {string} repoRoot
 * @param {string} file repo-relative, forward slashes
 * @returns {{ dir: string, name: string } | null}
 */
export function findProject(repoRoot, file) {
  const parts = file.split('/').slice(0, -1);
  while (parts.length > 0) {
    const dir = parts.join('/');
    /** @type {string[]} */
    let entries;
    try {
      entries = readdirSync(join(repoRoot, dir));
    } catch {
      entries = [];
    }
    const csproj = entries.find((e) => e.toLowerCase().endsWith('.csproj'));
    if (csproj) return { dir, name: csproj.slice(0, -'.csproj'.length) };
    parts.pop();
  }
  return null;
}
