// ai-status flow ... 하위 명령
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runCliInGhostty } from '../open.js';
import { FLOW_DIR, discardFlow, loadFlows, newId, runReviewFlow, type FlowState } from './review-flow.js';

export const FLOW_HELP = `ai-status flow — Claude Code와 Codex를 이어서 일 시키기

사용법
  ai-status flow review "할 일" [옵션]   Claude가 구현 → Codex가 리뷰 → Claude가 반영 → 승인 대기
      --repo <폴더>     작업할 저장소(기본: 지금 폴더)
      --rounds <N>      리뷰 지적을 반영하는 최대 횟수(기본 2)
      --allow <도구>    Claude에게 추가로 허용할 도구. 여러 번 쓸 수 있음
                        예: --allow "Bash(pnpm vitest*)"
      --detach          백그라운드로 돌리고 바로 돌아온다(진행은 현황 창에서, 출력은 흐름 폴더의 output.log)
  ai-status flow list               흐름 목록
  ai-status flow show <ID>          흐름 상세(리뷰 지적, 변경 파일)
  ai-status flow diff <ID>          바뀐 내용 보기(git diff, q로 닫기)
  ai-status flow open <ID>          Ghostty 새 창에서 바뀐 내용 보기(현황 창 카드 클릭과 같음)
  ai-status flow discard <ID>       흐름의 워크트리와 브랜치를 지운다(변경 내용도 사라짐)

  모든 저장소의 흐름은 현황 창(메뉴바 앱) 위쪽 '오케스트레이션' 줄에 함께 보인다.

동작
  - 저장소의 마지막 커밋에서 ~/.ai-status/worktrees/<프로젝트>/<ID> 워크트리와
    ai-flow/<ID> 브랜치를 새로 만들어 그 안에서만 작업한다. 원래 폴더는 건드리지 않는다.
  - Claude는 파일 수정과 검사 명령(타입 검사·테스트·빌드)만 확인 없이 할 수 있다.
    커밋·push·브랜치 변경은 막혀 있다.
  - Codex는 읽기 전용으로 리뷰한다. blocker·major 지적이 없으면 통과다.
  - 끝나면 커밋하지 않고 '승인 대기'로 멈춘다. 변경을 보고 직접 커밋·병합한다.
`;

const STATUS_KO: Record<FlowState['status'], string> = {
  running: '진행 중',
  awaiting_approval: '승인 대기',
  failed: '실패',
  stopped: '중단',
};

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function optionAll(args: string[], name: string): string[] {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === name && args[i + 1]) out.push(args[i + 1]);
  });
  return out;
}

/** 옵션과 그 값을 뺀 나머지 인자 */
function positional(args: string[]): string[] {
  const withValue = new Set(['--repo', '--rounds', '--allow', '--id']);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (withValue.has(args[i])) i++;
    else out.push(args[i]);
  }
  return out;
}

function find(id: string | undefined): FlowState {
  const flows = loadFlows();
  const f = id ? flows.find((x) => x.id === id || x.id.endsWith(id)) : flows[0];
  if (!f) {
    process.stderr.write(id ? `흐름 ${id}을(를) 찾지 못했어요.\n` : '흐름이 없어요.\n');
    process.exit(1);
  }
  return f;
}

export async function flowCommand(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || args.includes('--help') || args.includes('-h')) {
    process.stdout.write(FLOW_HELP);
    return;
  }

  if (sub === 'review') {
    const task = positional(rest).join(' ').trim();
    if (!task) {
      process.stderr.write('할 일을 적어 주세요. 예: ai-status flow review "로그인 실패 메시지를 한국어로 바꿔줘"\n');
      process.exit(1);
    }
    const rounds = Number(option(rest, '--rounds') ?? 2);
    const repo = path.resolve(option(rest, '--repo') ?? process.cwd());
    if (rest.includes('--detach')) {
      // 같은 명령을 백그라운드 프로세스로 다시 띄운다. 이 프로세스(또는 메뉴바 앱)가 끝나도 흐름은 계속 돈다
      const id = newId();
      const dir = path.join(FLOW_DIR, id);
      fs.mkdirSync(dir, { recursive: true });
      const log = fs.openSync(path.join(dir, 'output.log'), 'a');
      const childArgs = [process.argv[1], 'flow', 'review', ...rest.filter((a) => a !== '--detach'), '--repo', repo, '--id', id];
      const child = spawn(process.execPath, childArgs, { cwd: repo, detached: true, stdio: ['ignore', log, log] });
      child.unref();
      process.stdout.write(`흐름 ${id}을(를) 백그라운드로 시작했어요. 진행은 현황 창에서 볼 수 있어요.\n`);
      return;
    }
    await runReviewFlow({
      id: option(rest, '--id'),
      task,
      repo,
      rounds: Number.isFinite(rounds) && rounds >= 0 ? Math.floor(rounds) : 2,
      allow: optionAll(rest, '--allow'),
    });
    return;
  }

  if (sub === 'list') {
    const flows = loadFlows();
    if (!flows.length) {
      process.stdout.write('흐름이 없어요.\n');
      return;
    }
    for (const f of flows) {
      const task = f.task.replace(/\s+/g, ' ');
      process.stdout.write(`${f.id}  ${STATUS_KO[f.status].padEnd(5)}  ${f.project}  ${task.length > 60 ? `${task.slice(0, 59)}…` : task}\n`);
    }
    return;
  }

  if (sub === 'show') {
    const f = find(rest[0]);
    process.stdout.write(`${f.id}  ${STATUS_KO[f.status]}  (${f.step}, 리뷰 ${f.reviews.length}회)\n`);
    process.stdout.write(`할 일      ${f.task}\n저장소    ${f.repo}\n워크트리  ${f.worktree}\n브랜치    ${f.branch}\n`);
    if (f.error) process.stdout.write(`오류      ${f.error}\n`);
    for (const r of f.reviews) {
      process.stdout.write(`\n리뷰 ${r.round}회차: ${r.review ? `${r.review.verdict === 'pass' ? '통과' : '고칠 것 있음'} — ${r.review.summary}` : r.error}\n`);
      for (const i of r.review?.issues ?? []) {
        process.stdout.write(`  [${i.severity}] ${i.file}${i.line ? `:${i.line}` : ''} ${i.problem}\n`);
      }
    }
    if (f.diffStat) process.stdout.write(`\n${f.diffStat}\n`);
    return;
  }

  if (sub === 'diff') {
    const f = find(rest[0]);
    if (!fs.existsSync(f.worktree)) {
      process.stderr.write(`워크트리가 없어요: ${f.worktree}\n`);
      process.exit(1);
    }
    // 새 파일도 보이도록 '추가 예정' 표시만 하고(내용은 스테이징하지 않음) 기준 커밋과 비교한다
    execFileSync('git', ['-C', f.worktree, 'add', '--intent-to-add', '--all']);
    process.stdout.write(`\x1b]0;흐름 ${f.id} 변경\x07`);
    try {
      execFileSync('git', ['-C', f.worktree, '-c', 'core.pager=less -R', '--paginate', 'diff', '--stat', '--patch', f.base], { stdio: 'inherit' });
    } catch {
      // less에서 빠져나오면 종료 코드가 0이 아닐 수 있다
    }
    return;
  }

  if (sub === 'open') {
    const f = find(rest[0]);
    runCliInGhostty(['flow', 'diff', f.id]);
    return;
  }

  if (sub === 'discard') {
    if (!rest[0]) {
      process.stderr.write('지울 흐름 ID를 적어 주세요. ai-status flow list로 확인할 수 있어요.\n');
      process.exit(1);
    }
    const f = find(rest[0]);
    discardFlow(f.id);
    process.stdout.write(`흐름 ${f.id}을(를) 지웠어요.\n`);
    return;
  }

  process.stderr.write(`알 수 없는 명령: ${sub}\n\n${FLOW_HELP}`);
  process.exit(1);
}
