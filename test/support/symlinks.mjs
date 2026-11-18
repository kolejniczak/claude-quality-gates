import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Whether this machine lets the tests make symlinks to files and to directories: Windows needs
 * Developer Mode or admin. A junction needs neither, but git for Windows does not list one as
 * untracked, so it cannot stand in for a directory symlink.
 */
export function canSymlink() {
  const dir = mkdtempSync(join(tmpdir(), 'qg-link-'));
  try {
    writeFileSync(join(dir, 'target'), '');
    mkdirSync(join(dir, 'targetDir'));
    symlinkSync('target', join(dir, 'link'), 'file');
    symlinkSync('targetDir', join(dir, 'dirLink'), 'dir');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
