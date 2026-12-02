import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TITLE = 'ai-status';

const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Ghostty에서 대시보드 창을 연다.
 * 제목이 ai-status인 터미널이 있으면 그 창을 앞으로 가져오고, 없으면 새 창을 만든다.
 */
export function openInGhostty() {
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  // Ghostty의 command는 로그인 셸 PATH를 거치지 않을 수 있어 node와 스크립트를 절대 경로로 넘긴다
  const command = `${q(process.execPath)} ${q(cli)}`;
  const script = `
tell application "Ghostty"
  set found to (every terminal whose name is ${q(TITLE)})
  if (count of found) > 0 then
    focus (item 1 of found)
  else
    set cfg to new surface configuration
    set command of cfg to ${q(command)}
    new window with configuration cfg
  end if
  activate
end tell`;
  execFileSync('osascript', ['-e', script], { stdio: ['ignore', 'ignore', 'inherit'] });
}

/** Ghostty 새 창에서 ai-status 하위 명령을 실행한다(예: ["flow", "diff", "<ID>"]) */
export function runCliInGhostty(args: string[]) {
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  const command = [process.execPath, cli, ...args].map(q).join(' ');
  const script = `
tell application "Ghostty"
  set cfg to new surface configuration
  set command of cfg to ${q(command)}
  new window with configuration cfg
  activate
end tell`;
  execFileSync('osascript', ['-e', script], { stdio: ['ignore', 'ignore', 'inherit'] });
}
