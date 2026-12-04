// 흐름을 시작할 저장소 후보: Claude·Codex로 최근에 작업한 폴더의 git 저장소(메인 체크아웃).
// 세션이 오래돼 목록에서 빠져도 기억하도록 ~/.ai-status/repos.json에 마지막 사용 시각을 쌓아 둔다.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILE = path.join(os.homedir(), '.ai-status', 'repos.json');
const MAX = 20;

/** cwd → 메인 저장소 경로(워크트리면 원래 저장소). git 저장소가 아니면 null */
const rootCache = new Map<string, string | null>();

function mainRepo(cwd: string): string | null {
  if (rootCache.has(cwd)) return rootCache.get(cwd)!;
  let root: string | null = null;
  try {
    // --git-common-dir: 워크트리 안에서도 원래 저장소의 .git을 가리킨다
    const common = execFileSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    root = path.basename(common) === '.git' ? path.dirname(common) : null;
  } catch {
    root = null;
  }
  rootCache.set(cwd, root);
  return root;
}

/** 폴더가 git 저장소 안에 있는지(하위 폴더 포함) */
const gitCache = new Map<string, boolean>();
function inGit(p: string): boolean {
  if (gitCache.has(p)) return gitCache.get(p)!;
  let ok = mainRepo(p) !== null;
  if (!ok) {
    try {
      execFileSync('git', ['-C', p, 'rev-parse', '--show-toplevel'], { stdio: 'ignore', timeout: 3000 });
      ok = true;
    } catch {
      ok = false;
    }
  }
  gitCache.set(p, ok);
  return ok;
}

let known: Record<string, number> | undefined;

function load(): Record<string, number> {
  if (known) return known;
  try {
    known = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    known = seed();
  }
  return known!;
}

/**
 * 처음 한 번: Claude(~/.claude.json의 projects)와 Codex(~/.codex/config.toml의 [projects."…"])가
 * 기억하는 폴더로 목록을 채운다. 최근도는 .git 폴더의 수정 시각으로 어림한다.
 */
function seed(): Record<string, number> {
  const dirs = new Set<string>();
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    for (const p of Object.keys(cfg.projects ?? {})) dirs.add(p);
  } catch {
    // 없으면 넘어간다
  }
  try {
    const toml = fs.readFileSync(path.join(os.homedir(), '.codex', 'config.toml'), 'utf8');
    for (const m of toml.matchAll(/^\[projects\."([^"]+)"\]/gm)) dirs.add(m[1]);
  } catch {
    // 없으면 넘어간다
  }
  const out: Record<string, number> = {};
  for (const d of dirs) {
    if (d === os.homedir() || d.includes('/.ai-status/worktrees/') || !fs.existsSync(d)) continue;
    const root = mainRepo(d);
    if (!root || root === os.homedir()) continue;
    try {
      const at = fs.statSync(path.join(root, '.git')).mtimeMs;
      out[root] = Math.max(out[root] ?? 0, at);
    } catch {
      // .git을 못 읽으면 건너뛴다
    }
  }
  return out;
}

export interface Repo {
  path: string;
  name: string;
  /** git 저장소인지(아니면 워크트리·자동 교차 리뷰를 쓸 수 없다) */
  git: boolean;
}

function save(k: Record<string, number>) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(k));
  } catch {
    // 저장 실패해도 메모리 목록으로 계속
  }
}

/** 사용자가 직접 고른 작업 폴더를 목록 맨 위에 올린다(git 저장소가 아니어도, 하위 폴더여도 그대로) */
export function rememberFolder(p: string) {
  const k = load();
  k[p] = Date.now();
  known = k;
  save(k);
}

/** 세션들의 (cwd, 마지막 활동 시각)으로 목록을 갱신하고 최근 순으로 돌려준다 */
export function recentRepos(seen: { cwd: string; at: number }[]): Repo[] {
  const k = load();
  let changed = false;
  for (const { cwd, at } of seen) {
    if (!cwd || cwd.includes('/.ai-status/worktrees/') || cwd === os.homedir()) continue;
    // 직접 고른 폴더(목록에 그대로 있는 경로)는 그 폴더를, 아니면 git 저장소 본체를 올린다
    const root = k[cwd] !== undefined ? cwd : mainRepo(cwd);
    if (!root || root === os.homedir()) continue;
    if ((k[root] ?? 0) < at) {
      k[root] = at;
      changed = true;
    }
  }
  const list = Object.entries(k)
    .filter(([p]) => fs.existsSync(p))
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX);
  if (changed) {
    known = Object.fromEntries(list);
    save(known);
  }
  return list.map(([p]) => ({ path: p, name: path.basename(p), git: inGit(p) }));
}
