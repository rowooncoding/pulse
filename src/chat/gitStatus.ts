// 대화가 작업하는 폴더의 git 상태: 브랜치·시작점·원격과의 차이·커밋·변경 내용(diff)
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface GitCommit {
  sha: string;
  subject: string;
  at: number;
}

export interface GitStatus {
  repo: boolean;
  cwd: string;
  /** 지금 꺼내 둔 브랜치(분리된 HEAD면 없음) */
  branch?: string;
  head?: GitCommit;
  /**
   * 변경을 비교하는 기준.
   * start: 이 대화 전용 워크트리 → 브랜치를 만든 커밋(이후의 커밋 + 커밋 안 한 변경을 모두 보여 준다)
   * head: 원래 폴더에서 바로 작업 → 마지막 커밋(커밋 안 한 변경만)
   */
  base?: { sha: string; from?: string; kind: 'start' | 'head' };
  /** 원격 추적 브랜치와의 차이 */
  upstream?: { name: string; ahead: number; behind: number };
  /** 시작점 이후 커밋(최신이 먼저, 최대 50개) */
  commits: GitCommit[];
  /** 커밋하지 않은 변경이 있는 파일(새 파일 포함) */
  dirty: string[];
  /** 기준 대비 변경(unified diff). 너무 크면 잘라 낸다 */
  diff: string;
  truncated: boolean;
}

const MAX_DIFF = 1_500_000;
const MAX_UNTRACKED = 40;
const MAX_UNTRACKED_SIZE = 300_000;

/** git 실행. 실패해도 출력(예: diff --no-index는 차이가 있으면 종료 코드 1)을 돌려준다 */
async function g(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await run('git', ['-C', cwd, '-c', 'core.quotepath=false', ...args], { maxBuffer: 20_000_000, timeout: 20_000 });
    return stdout;
  } catch (e) {
    return (e as { stdout?: string }).stdout ?? '';
  }
}

function parseCommits(out: string): GitCommit[] {
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [sha, subject, at] = l.split('\x1f');
      return { sha, subject, at: Number(at) * 1000 };
    });
}

const LOG_FMT = '--format=%h%x1f%s%x1f%ct';

/**
 * @param o.ownWorktree 이 대화(또는 부모 대화)를 위해 Pulse가 만든 워크트리인지
 * @param o.base 워크트리를 만들 때 기록해 둔 시작 커밋
 */
export async function readGitStatus(cwd: string, o: { ownWorktree: boolean; base?: { sha: string; branch: string } }): Promise<GitStatus> {
  const empty: GitStatus = { repo: false, cwd, commits: [], dirty: [], diff: '', truncated: false };
  if (!fs.existsSync(cwd)) return empty;
  const top = (await g(cwd, ['rev-parse', '--show-toplevel'])).trim();
  if (!top) return empty;

  const st: GitStatus = { ...empty, repo: true, cwd: top };
  const ref = (await g(top, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  if (ref && ref !== 'HEAD') st.branch = ref;
  st.head = parseCommits(await g(top, ['log', '-1', LOG_FMT]))[0];

  // 비교 기준: 전용 워크트리면 브랜치를 만든 커밋(기록이 없으면 브랜치 reflog의 첫 항목)
  let baseSha: string | undefined;
  if (o.ownWorktree) {
    baseSha = o.base?.sha;
    if (!baseSha && st.branch) baseSha = (await g(top, ['reflog', 'show', '--format=%H', `refs/heads/${st.branch}`])).trim().split('\n').pop();
    if (baseSha && !(await g(top, ['rev-parse', '--verify', '--quiet', `${baseSha}^{commit}`])).trim()) baseSha = undefined;
  }
  if (baseSha) st.base = { sha: baseSha.slice(0, 12), from: o.base?.branch, kind: 'start' };
  else if (st.head) st.base = { sha: st.head.sha, kind: 'head' };

  // 원격 추적 브랜치
  const up = (await g(top, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])).trim();
  if (up) {
    const [behind, ahead] = (await g(top, ['rev-list', '--left-right', '--count', `${up}...HEAD`])).trim().split(/\s+/).map(Number);
    st.upstream = { name: up, ahead: ahead || 0, behind: behind || 0 };
  }

  if (st.base?.kind === 'start') st.commits = parseCommits(await g(top, ['log', LOG_FMT, '-n', '50', `${baseSha}..HEAD`]));

  // 커밋 안 한 변경(-z: 공백·한글 파일 이름도 그대로)
  const entries = (await g(top, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).split('\0');
  const untracked: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.length < 4) continue;
    const xy = e.slice(0, 2);
    const file = e.slice(3);
    st.dirty.push(file);
    if (xy === '??') untracked.push(file);
    if (xy[0] === 'R' || xy[0] === 'C') i++; // 이름 바꾸기는 다음 항목이 원래 이름
  }

  // 기준 대비 변경: 추적 중인 파일(커밋한 것 + 커밋 안 한 것) + 새 파일
  if (st.base) {
    let diff = await g(top, ['diff', '-M', '--no-color', '--no-ext-diff', st.base.kind === 'start' ? baseSha! : 'HEAD']);
    for (const f of untracked.slice(0, MAX_UNTRACKED)) {
      if (diff.length > MAX_DIFF) break;
      try {
        if (fs.statSync(path.join(top, f)).size > MAX_UNTRACKED_SIZE) continue;
      } catch {
        continue;
      }
      diff += await g(top, ['diff', '--no-index', '--no-color', '--no-ext-diff', '--', '/dev/null', f]);
    }
    if (diff.length > MAX_DIFF) {
      st.diff = diff.slice(0, diff.lastIndexOf('\ndiff --git ', MAX_DIFF) + 1 || MAX_DIFF);
      st.truncated = true;
    } else st.diff = diff;
  }
  return st;
}
