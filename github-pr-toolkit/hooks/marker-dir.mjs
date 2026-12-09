// Where code-critic's marker files live: the run marker (`.lock`), `.assessing`, `.ctxmark` and
// the worktree ledgers. It is the repo's COMMON git dir — the same value as
// `git rev-parse --git-common-dir`, which the command and skill use to arm them —
// so a session running in a linked worktree (where `.git` is a file, not a
// directory) reads the markers it armed. `<cwd>/.git` is only the fallback for a
// cwd git cannot resolve.
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const memo = new Map();

export function markerDir(cwd) {
  const base = cwd || process.cwd();
  if (memo.has(base)) return memo.get(base);
  let dir = join(base, '.git');
  try {
    const out = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: base,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    if (out) dir = resolve(base, out);
  } catch {}
  memo.set(base, dir);
  return dir;
}
