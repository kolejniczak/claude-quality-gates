// Vitest setup: tests make throwaway repos under os.tmpdir() and compare the paths the runner
// prints with the ones they made. git and process.cwd() give the resolved path, which is not
// os.tmpdir() where that is a symlink (macOS: /var is /private/var) or holds an 8.3 short name
// (Windows CI: C:\Users\RUNNER~1). Point the temp dir at its resolved path, for the tests and
// for every process they start, so both sides name the same directory.
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';

const resolved = realpathSync.native(tmpdir());
for (const name of process.platform === 'win32' ? ['TEMP', 'TMP'] : ['TMPDIR']) process.env[name] = resolved;
