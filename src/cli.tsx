#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import React from 'react';
import { render } from 'ink';
import { Store, conflicts, isVisible } from './store.js';
import { App } from './ui/App.js';
import { openInGhostty } from './open.js';
import { flowCommand } from './flow/cli.js';
import { flowSummaries, updateFlow } from './flow/review-flow.js';
import { recentRepos } from './repos.js';
import { serve } from './server.js';
import crypto from 'node:crypto';

const HELP = `ai-status — Claude Code와 Codex 작업 상태 대시보드

사용법
  ai-status           터미널 대시보드 열기
  ai-status --json    지금 상태를 JSON으로 한 번 출력
  ai-status open      Ghostty에서 대시보드 창 열기(이미 있으면 앞으로)
  ai-status menubar   메뉴바 앱 실행(~/Applications/Pulse.app)
  ai-status ai-key    AI 요약용 Anthropic API 키를 macOS 키체인에 등록(입력값은 화면에 보이지 않음)
  ai-status ai-key --remove   등록한 키 삭제
  ai-status watch     메뉴바 앱용: 진행 중·완료 세션을 1.5초마다 JSON 한 줄로 출력
                      (표준 입력으로 "ack <key>", "ackall" 명령을 받는다)
  ai-status serve     메뉴바 앱용: watch 출력 + 채팅 화면 서버(127.0.0.1, 토큰 필요)
  ai-status flow review "할 일"   Claude 구현 → Codex 리뷰 → Claude 반영 → 승인 대기
                      (자세한 옵션: ai-status flow --help)
`;

const args = process.argv.slice(2);

if (args[0] !== 'flow' && (args.includes('-h') || args.includes('--help'))) {
  process.stdout.write(HELP);
} else if (args[0] === 'open') {
  openInGhostty();
} else if (args[0] === 'menubar') {
  execFileSync('open', ['-b', 'local.ai-status.menubar'], { stdio: 'inherit' });
} else if (args[0] === 'ai-key') {
  const base = ['-s', 'ai-status', '-a', 'anthropic'];
  if (args.includes('--remove')) {
    execFileSync('/usr/bin/security', ['delete-generic-password', ...base], { stdio: 'inherit' });
  } else {
    // -w를 값 없이 마지막에 두면 security가 직접 키를 두 번 물어본다(셸 기록·화면에 남지 않음)
    process.stdout.write('Anthropic API 키를 붙여 넣고 Enter를 누르세요(두 번 묻습니다).\n');
    execFileSync('/usr/bin/security', ['add-generic-password', ...base, '-U', '-w'], { stdio: 'inherit' });
    process.stdout.write('등록했어요. 메뉴바 앱이 1분 안에 AI 요약을 켭니다.\n');
  }
} else if (args[0] === 'watch') {
  watch();
} else if (args[0] === 'serve') {
  // 메뉴바 앱이 띄운다: 포트와 토큰은 환경 변수로 받고, 없으면(직접 실행) 만들어 주소를 알려 준다
  const i = args.indexOf('--port');
  const port = Number(i >= 0 ? args[i + 1] : process.env.AI_STATUS_PORT ?? 47821);
  const token = process.env.AI_STATUS_TOKEN || crypto.randomBytes(24).toString('hex');
  if (!process.env.AI_STATUS_TOKEN) process.stderr.write(`채팅 화면: http://127.0.0.1:${port}/?t=${token}\n`);
  serve({ port, token });
} else if (args[0] === 'flow') {
  flowCommand(args.slice(1)).catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
} else if (args.includes('--json') || !process.stdout.isTTY) {
  const store = new Store();
  // git 브랜치는 비동기로 채워지므로 잠깐 기다렸다 다시 읽는다
  store.collect();
  setTimeout(() => {
    process.stdout.write(`${JSON.stringify(store.collect(), null, 2)}\n`);
  }, 300);
} else {
  const out = process.stdout;
  out.write('\x1b]0;ai-status\x07'); // 창 제목: ai-status open이 이 창을 찾는 기준
  out.write('\x1b[?1049h\x1b[H'); // 대체 화면으로 전환해 스크롤백을 남기지 않는다
  const restore = () => out.write('\x1b[?1049l');
  process.on('exit', restore);
  const app = render(<App store={new Store()} />, { exitOnCtrlC: false });
  app.waitUntilExit().then(() => process.exit(0));
}

function watch() {
  // 읽는 쪽이 끊기면(EPIPE) 조용히 끝낸다
  process.stdout.on('error', () => process.exit(0));
  const store = new Store({ ai: true });
  const emit = () => {
    const all = store.collect();
    // 흐름이 띄운 Claude·Codex 세션은 흐름 카드에 같이 보이므로 도구 열에서는 뺀다
    const sessions = all.filter((s) => isVisible(s) && !s.cwd.includes('/.ai-status/worktrees/'));
    const flows = flowSummaries();
    // 흐름 입력칸의 저장소 후보: 최근 작업한 폴더와 흐름을 돌린 저장소
    const repos = recentRepos([
      ...all.map((s) => ({ cwd: s.cwd, at: s.lastActivityAt })),
      ...flows.map((f) => ({ cwd: f.repo, at: f.startedAt })),
    ]);
    process.stdout.write(`${JSON.stringify({ at: Date.now(), sessions, conflicts: conflicts(all), ai: store.aiStatus, flows, repos })}\n`);
  };
  emit();
  const timer = setInterval(emit, 1500);

  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      const [cmd, key] = line.split(/\s+/, 2);
      if (cmd === 'ack' && key) store.ack(key);
      else if (cmd === 'flow-hide' && key) updateFlow(key, { hidden: true });
      else if (cmd === 'ackall') store.ack(...store.collect().filter((s) => s.state === 'done').map((s) => s.key));
      else continue;
      emit();
    }
  });
  // 부모(메뉴바 앱)가 종료되면 같이 끝낸다
  process.stdin.on('end', () => {
    clearInterval(timer);
    process.exit(0);
  });
}
