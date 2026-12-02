// "구현 → 교차 리뷰" 흐름
// 1. 저장소의 현재 커밋에서 이 작업 전용 워크트리와 브랜치를 만든다(원래 폴더는 건드리지 않는다)
// 2. Claude Code가 구현한다
// 3. Codex가 읽기 전용으로 리뷰하고, 정해진 JSON 형식으로 판정(pass/changes)과 지적을 돌려준다
// 4. blocker·major 지적이 있으면 Claude가 같은 세션에서 반영하고 다시 리뷰한다(최대 rounds번)
// 5. 끝나면 '승인 대기'로 멈춘다. 커밋·push·병합은 하지 않는다(사람이 확인하고 결정)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REVIEW_SCHEMA, children, runClaude, runCodexReview, type Review, type ReviewIssue } from './agents.js';

export const FLOW_DIR = path.join(os.homedir(), '.ai-status', 'flows');
export const WORKTREE_DIR = path.join(os.homedir(), '.ai-status', 'worktrees');

export type FlowStatus = 'running' | 'awaiting_approval' | 'failed' | 'stopped';
export type FlowStep = 'setup' | 'implement' | 'review' | 'fix' | 'finished';

export interface FlowState {
  id: string;
  kind: 'review';
  task: string;
  repo: string;
  project: string;
  worktree: string;
  branch: string;
  base: string;
  status: FlowStatus;
  step: FlowStep;
  round: number;
  maxRounds: number;
  claudeSession?: string;
  reviews: { round: number; review?: Review; error?: string; threadId?: string }[];
  /** 마지막 Claude 답변(구현·반영 설명) */
  claudeNote?: string;
  diffStat?: string;
  error?: string;
  costUsd: number;
  /** 흐름을 돌리는 프로세스(터미널을 닫아 죽었는지 확인용) */
  pid?: number;
  /** 지금 하고 있는 동작 한 줄(도구 사용) */
  activity?: string;
  /** 현황 창에서 숨김 */
  hidden?: boolean;
  startedAt: number;
  updatedAt: number;
  log: { at: number; text: string }[];
}

export interface ReviewFlowOptions {
  /** 미리 정한 흐름 ID(백그라운드 실행 때 부모가 정해 준다) */
  id?: string;
  task: string;
  repo: string;
  rounds: number;
  /** 추가로 허용할 Claude 도구(예: "Bash(pnpm test*)") */
  allow: string[];
}

/** 구현 단계에서 Claude가 확인 없이 쓸 수 있는 도구. 셸은 읽기용 git과 검사·빌드 명령만 */
export const ALLOWED = [
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'Glob',
  'Grep',
  'TodoWrite',
  'Bash(git status*)',
  'Bash(git diff*)',
  'Bash(git log*)',
  'Bash(git show*)',
  'Bash(ls*)',
  'Bash(pnpm test*)',
  'Bash(pnpm lint*)',
  'Bash(pnpm typecheck*)',
  'Bash(pnpm build*)',
  'Bash(pnpm exec tsc*)',
  'Bash(npm test*)',
  'Bash(npx tsc*)',
  'Bash(node --test*)',
];

/** 허용 목록과 상관없이 막는 명령: 공유되거나 되돌리기 어려운 git 조작 */
export const DISALLOWED = [
  'Bash(git push*)',
  'Bash(git commit*)',
  'Bash(git reset*)',
  'Bash(git checkout*)',
  'Bash(git switch*)',
  'Bash(git rebase*)',
  'Bash(git merge*)',
  'Bash(git branch -D*)',
  'Bash(git worktree*)',
  'Bash(rm -rf*)',
];

const RESET = '\x1b[0m';
const color = (code: string) => (s: string) => (process.stdout.isTTY ? `\x1b[${code}m${s}${RESET}` : s);
const gray = color('38;2;140;146;160');
const claudeC = color('38;2;255;122;77');
const codexC = color('38;2;45;212;191');
const green = color('38;2;52;211;153');
const amber = color('38;2;251;191;36');
const red = color('38;2;251;113;133');
const bold = color('1');

const clock = () => new Date().toTimeString().slice(0, 8);

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function newId(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const alive = (pid?: number) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

export function loadFlows(): FlowState[] {
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(FLOW_DIR);
  } catch {
    return [];
  }
  const out: FlowState[] = [];
  for (const id of ids) {
    try {
      const s: FlowState = JSON.parse(fs.readFileSync(path.join(FLOW_DIR, id, 'state.json'), 'utf8'));
      // 진행 중인데 프로세스가 없으면(터미널을 닫았거나 강제 종료) 중단으로 본다
      if (s.status === 'running' && !alive(s.pid)) {
        s.status = 'stopped';
        s.error ??= '흐름을 돌리던 프로세스가 끝났어요(터미널을 닫았을 수 있어요).';
      }
      out.push(s);
    } catch {
      // 깨졌거나 만들다 만 흐름은 건너뛴다
    }
  }
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

const blocking = (r?: Review) => (r?.issues ?? []).filter((i) => i.severity !== 'minor');

function issueText(issues: ReviewIssue[]): string {
  return issues
    .map((i, n) => {
      const where = i.file ? `${i.file}${i.line ? `:${i.line}` : ''}` : '(위치 없음)';
      return `${n + 1}. [${i.severity}] ${where}\n   문제: ${i.problem}\n   제안: ${i.suggestion}`;
    })
    .join('\n');
}

function implementPrompt(task: string): string {
  return [
    task,
    '',
    '---',
    '작업 규칙(오케스트레이터가 붙임):',
    '- 이 폴더는 이 작업만을 위한 git 워크트리다. 파일만 고치고 커밋·push·브랜치 변경은 하지 않는다.',
    '- 확인 질문을 할 수 없는 자동 실행이다. 애매한 부분은 합리적으로 판단하고, 판단한 내용을 마지막에 적는다.',
    '- 끝나면 무엇을 바꿨는지, 검사(타입 검사·테스트)를 돌렸는지 짧게 정리한다.',
  ].join('\n');
}

function reviewPrompt(s: FlowState, prev?: Review): string {
  const lines = [
    '너는 코드 리뷰어다. 파일은 절대 고치지 않는다.',
    `이 저장소에서 기준 커밋 ${s.base.slice(0, 12)} 이후 바뀐 내용을 리뷰한다.`,
    `변경 확인: \`git diff ${s.base}\` 와 \`git status --short\`(새 파일 포함).`,
    '',
    '원래 요청:',
    s.task,
    '',
    '구현자(Claude Code)의 설명:',
    s.claudeNote?.slice(0, 3000) || '(없음)',
    '',
    '볼 것: 요청을 제대로 이뤘는지, 버그, 빠진 예외 처리, 기존 동작을 깨뜨리는지, 타입 오류.',
    '심각도: blocker(동작이 틀리거나 깨짐), major(고쳐야 할 결함), minor(취향·스타일·사소한 개선).',
    '판단 기준은 요청 범위와 실제로 일어날 법한 사용이다. 요청에 없는 극단적 경우(부동소수점 최댓값·오버플로·정밀도 한계,',
    '비현실적인 입력 조합 등)나 요청 밖의 추가 개선은 minor로 둔다. 지난 회차에 없던 새 지적을 major로 올릴 때는 실제 사용에서 생기는 문제여야 한다.',
    'blocker·major가 하나도 없으면 verdict는 pass, 있으면 changes.',
    'summary는 한국어 한두 문장. 지적도 한국어로 쓴다.',
  ];
  if (prev) {
    lines.push('', '지난 리뷰에서 지적한 내용이다. 반영됐는지도 확인한다:', issueText(prev.issues));
  }
  return lines.join('\n');
}

function fixPrompt(r: Review): string {
  return [
    '리뷰어(Codex)의 지적이다. 타당한 것은 고치고, 동의하지 않는 것은 이유를 짧게 적는다.',
    '같은 규칙: 커밋·push 하지 않는다.',
    '',
    `리뷰 요약: ${r.summary}`,
    '',
    issueText(r.issues),
  ].join('\n');
}

export async function runReviewFlow(o: ReviewFlowOptions): Promise<FlowState> {
  const repo = git(o.repo, ['rev-parse', '--show-toplevel']);
  const project = path.basename(repo);
  const base = git(repo, ['rev-parse', 'HEAD']);
  const dirty = git(repo, ['status', '--porcelain']);
  const id = o.id ?? newId();
  const dir = path.join(FLOW_DIR, id);
  fs.mkdirSync(dir, { recursive: true });

  const s: FlowState = {
    id,
    kind: 'review',
    task: o.task,
    repo,
    project,
    worktree: path.join(WORKTREE_DIR, project, id),
    branch: `ai-flow/${id}`,
    base,
    status: 'running',
    step: 'setup',
    round: 0,
    maxRounds: o.rounds,
    reviews: [],
    costUsd: 0,
    pid: process.pid,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    log: [],
  };

  const save = () => {
    s.updatedAt = Date.now();
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(s, null, 2));
  };
  const say = (text: string, plain = text) => {
    process.stdout.write(`${gray(clock())}  ${text}\n`);
    s.log.push({ at: Date.now(), text: plain });
    if (s.log.length > 300) s.log.splice(0, s.log.length - 300);
    save();
  };
  const tool = (who: 'claude' | 'codex') => (line: string) => {
    process.stdout.write(`${gray(clock())}    ${(who === 'claude' ? claudeC : codexC)('│')} ${gray(line)}\n`);
    s.activity = line;
    save();
  };

  // Ctrl+C: 자식 프로세스를 끝내고 상태를 '중단'으로 남긴다
  const onSigint = () => {
    for (const c of children) c.kill('SIGTERM');
    s.status = 'stopped';
    say(red('중단했어요.'), '중단했어요.');
    process.exit(130);
  };
  process.on('SIGINT', onSigint);

  try {
    say(bold(`흐름 ${id} 시작`) + gray(`  ${project} @ ${base.slice(0, 8)}`), `흐름 ${id} 시작`);
    if (dirty) say(amber('원래 폴더에 커밋하지 않은 변경이 있어요. 워크트리는 마지막 커밋 기준이라 그 변경은 포함되지 않아요.'));
    fs.mkdirSync(path.dirname(s.worktree), { recursive: true });
    git(repo, ['worktree', 'add', '-b', s.branch, s.worktree, base]);
    say(`워크트리 생성 ${gray(s.worktree)}`, `워크트리 생성 ${s.worktree}`);

    // 2. 구현
    s.step = 'implement';
    say(claudeC('Claude Code 구현 시작'), 'Claude Code 구현 시작');
    const impl = await runClaude({
      cwd: s.worktree,
      prompt: implementPrompt(o.task),
      allowedTools: [...ALLOWED, ...o.allow],
      disallowedTools: DISALLOWED,
      logFile: path.join(dir, 'claude-implement.jsonl'),
      progress: tool('claude'),
    });
    s.claudeSession = impl.sessionId;
    s.costUsd += impl.costUsd ?? 0;
    s.claudeNote = impl.result;
    if (impl.isError) throw new Error(`Claude 구현 실패: ${impl.result}`);
    say(claudeC('Claude Code 구현 완료'), 'Claude Code 구현 완료');

    fs.writeFileSync(path.join(dir, 'review-schema.json'), JSON.stringify(REVIEW_SCHEMA));
    let prev: Review | undefined;
    for (let round = 1; ; round++) {
      // 새 파일도 git diff에 보이도록 '추가 예정'으로만 표시한다(내용은 스테이징하지 않음)
      git(s.worktree, ['add', '--intent-to-add', '--all']);
      const stat = git(s.worktree, ['diff', '--shortstat', base]);
      if (!stat) throw new Error('바뀐 파일이 없어요. Claude 답변을 확인해 주세요.');

      // 3. 리뷰
      s.step = 'review';
      s.round = round;
      say(codexC(`Codex 리뷰 ${round}회차`) + gray(`  ${stat}`), `Codex 리뷰 ${round}회차 (${stat})`);
      const rv = await runCodexReview({
        cwd: s.worktree,
        prompt: reviewPrompt(s, prev),
        schemaFile: path.join(dir, 'review-schema.json'),
        outFile: path.join(dir, `review-${round}.json`),
        logFile: path.join(dir, `codex-review-${round}.jsonl`),
        progress: tool('codex'),
      });
      s.reviews.push({ round, review: rv.review, error: rv.error, threadId: rv.threadId });
      if (!rv.review) throw new Error(`Codex 리뷰 실패: ${rv.error}`);
      const must = blocking(rv.review);
      const minor = rv.review.issues.length - must.length;
      const head = must.length ? amber(`고칠 것 ${must.length}건`) : green('통과');
      say(`${codexC('Codex 판정')} ${head}${minor ? gray(` · 사소한 지적 ${minor}건`) : ''}  ${rv.review.summary}`,
        `Codex 판정: ${must.length ? `고칠 것 ${must.length}건` : '통과'}${minor ? `, 사소한 지적 ${minor}건` : ''} — ${rv.review.summary}`);
      for (const i of rv.review.issues) {
        const tag = i.severity === 'minor' ? gray(i.severity) : i.severity === 'blocker' ? red(i.severity) : amber(i.severity);
        process.stdout.write(`${gray(clock())}    ${codexC('│')} ${tag} ${i.file}${i.line ? `:${i.line}` : ''} ${i.problem}\n`);
      }

      // 멈추는 조건: 통과(blocker·major 없음) 또는 반영 횟수를 다 씀
      if (!must.length) break;
      if (round > o.rounds) {
        say(amber(`반영을 ${o.rounds}번 했지만 남은 지적이 있어요. 여기서 멈추고 확인을 기다려요.`));
        break;
      }

      // 4. 반영
      s.step = 'fix';
      say(claudeC(`Claude Code 반영 ${round}회차`), `Claude Code 반영 ${round}회차`);
      const fix = await runClaude({
        cwd: s.worktree,
        prompt: fixPrompt(rv.review),
        resume: s.claudeSession,
        allowedTools: [...ALLOWED, ...o.allow],
        disallowedTools: DISALLOWED,
        logFile: path.join(dir, `claude-fix-${round}.jsonl`),
        progress: tool('claude'),
      });
      s.costUsd += fix.costUsd ?? 0;
      if (fix.sessionId) s.claudeSession = fix.sessionId;
      if (fix.isError) throw new Error(`Claude 반영 실패: ${fix.result}`);
      s.claudeNote = fix.result;
      prev = rv.review;
    }

    // 5. 승인 대기
    git(s.worktree, ['add', '--intent-to-add', '--all']);
    s.diffStat = git(s.worktree, ['diff', '--stat', base]);
    s.step = 'finished';
    s.status = 'awaiting_approval';
    s.activity = undefined;
    say(green(bold('승인 대기')) + gray('  커밋·push는 하지 않았어요. 아래 명령으로 확인하세요.'), '승인 대기');
    process.stdout.write(`\n${s.diffStat}\n\n`);
    process.stdout.write(`${gray('변경 보기')}    git -C ${s.worktree} diff ${base.slice(0, 12)}\n`);
    process.stdout.write(`${gray('폴더 열기')}    open ${s.worktree}\n`);
    process.stdout.write(`${gray('브랜치')}       ${s.branch}\n`);
  } catch (err) {
    s.status = 'failed';
    s.error = err instanceof Error ? err.message : String(err);
    say(red(`실패: ${s.error}`), `실패: ${s.error}`);
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', onSigint);
    save();
  }
  return s;
}

/**
 * 흐름을 지운다: 워크트리(변경 내용 포함)·흐름 전용 브랜치·기록 폴더.
 * 원래 저장소의 다른 브랜치는 건드리지 않는다. 진행 중이면 먼저 흐름 프로세스를 끝낸다.
 */
export function discardFlow(id: string): void {
  const f = loadFlows().find((x) => x.id === id);
  if (!f) throw new Error('흐름을 찾지 못했어요');
  if (f.status === 'running' && f.pid) {
    try {
      process.kill(f.pid, 'SIGINT');
    } catch {
      // 이미 끝났으면 넘어간다
    }
  }
  if (fs.existsSync(f.worktree)) {
    try {
      execFileSync('git', ['-C', f.repo, 'worktree', 'remove', '--force', f.worktree], { stdio: 'ignore', timeout: 60_000 });
    } catch {
      // 저장소가 사라졌으면 폴더만 지운다
      fs.rmSync(f.worktree, { recursive: true, force: true });
    }
  }
  try {
    execFileSync('git', ['-C', f.repo, 'branch', '-D', f.branch], { stdio: 'ignore', timeout: 30_000 });
  } catch {
    // 이미 지워졌으면 넘어간다
  }
  fs.rmSync(path.join(FLOW_DIR, f.id), { recursive: true, force: true });
}

/** 흐름 상태 파일만 고친다(숨김 등) */
export function updateFlow(id: string, patch: Partial<FlowState>): void {
  const file = path.join(FLOW_DIR, id, 'state.json');
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...s, ...patch }, null, 2));
  } catch {
    // 없는 흐름은 무시
  }
}

/** 현황 창용 요약. 진행 중이거나, 숨기지 않았고 최근 3일 안에 움직인 흐름만 */
export function flowSummaries(now = Date.now()) {
  return loadFlows()
    .filter((f) => f.status === 'running' || (!f.hidden && now - f.updatedAt < 3 * 24 * 3600_000))
    .map((f) => {
      const last = f.reviews[f.reviews.length - 1];
      const issues = last?.review?.issues ?? [];
      const must = issues.filter((i) => i.severity !== 'minor').length;
      return {
        id: f.id,
        task: f.task,
        project: f.project,
        repo: f.repo,
        worktree: f.worktree,
        branch: f.branch,
        status: f.status,
        step: f.step,
        round: f.round,
        maxRounds: f.maxRounds,
        activity: f.status === 'running' ? f.activity : undefined,
        verdict: last?.review ? (must ? 'changes' : 'pass') : undefined,
        reviewSummary: last?.review?.summary,
        mustFix: must,
        minor: issues.length - must,
        error: f.error,
        diffStat: f.diffStat?.split('\n').pop()?.trim(),
        startedAt: f.startedAt,
        updatedAt: f.updatedAt,
      };
    });
}
