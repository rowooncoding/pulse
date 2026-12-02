import { execFile } from 'node:child_process';

const TTL = 60_000;
const cache = new Map<string, { branch?: string; at: number; pending: boolean }>();

/** cwd의 현재 브랜치. 비동기로 갱신하고, 그 사이에는 캐시 값을 돌려준다. */
export function branchOf(cwd: string): string | undefined {
  const now = Date.now();
  const hit = cache.get(cwd);
  if (hit && (hit.pending || now - hit.at < TTL)) return hit.branch;
  const entry = { branch: hit?.branch, at: now, pending: true };
  cache.set(cwd, entry);
  execFile('git', ['-C', cwd, 'branch', '--show-current'], { timeout: 3000 }, (err, stdout) => {
    entry.pending = false;
    entry.at = Date.now();
    entry.branch = err ? undefined : stdout.trim() || undefined;
  });
  return entry.branch;
}
