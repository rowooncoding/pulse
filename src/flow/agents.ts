// Claude Code·Codex를 화면 없이(헤드리스) 실행하고, 실시간 이벤트를 한 줄씩 받아 넘긴다.
// - Claude: claude -p ... --output-format stream-json --verbose
// - Codex:  codex exec --json ... --output-schema <파일> -o <파일>
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describeClaudeTool, summarize } from '../util/describe.js';

/** 실행 중인 자식 프로세스(중단할 때 같이 끝내려고 모아 둔다) */
export const children = new Set<ChildProcess>();

export interface Progress {
  (line: string): void;
}

/** 자식 프로세스를 띄우고 표준 출력을 JSON 줄 단위로 넘긴다. 원본 줄은 logFile에 그대로 남긴다 */
function runJsonl(cmd: string, args: string[], cwd: string, logFile: string, onJson: (o: any) => void): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const log = fs.createWriteStream(logFile, { flags: 'a' });
    // 메뉴바 앱에서 띄우면 PATH가 짧아 nvm에 설치한 claude를 못 찾는다. 지금 Node의 bin 폴더를 앞에 붙인다
    const PATH = [path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? ''].join(':');
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH } });
    children.add(child);
    let buf = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      log.write(chunk);
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          onJson(JSON.parse(line));
        } catch {
          // JSON이 아닌 줄은 로그에만 남긴다
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      children.delete(child);
      log.end();
      if (err.code === 'ENOENT') {
        const how = cmd === 'claude' ? 'npm install -g @anthropic-ai/claude-code' : 'brew install codex';
        reject(new Error(`'${cmd}' 명령을 찾지 못했어요. 지금 쓰는 Node에 설치돼 있지 않을 수 있어요 → ${how}`));
      } else reject(err);
    });
    child.on('close', (code) => {
      children.delete(child);
      log.end();
      resolve({ code: code ?? 1, stderr });
    });
  });
}

export interface ClaudeRun {
  sessionId?: string;
  result: string;
  isError: boolean;
  costUsd?: number;
}

export interface ClaudeOptions {
  cwd: string;
  prompt: string;
  /** 이어서 지시할 세션 ID(없으면 새 세션) */
  resume?: string;
  allowedTools: string[];
  disallowedTools: string[];
  logFile: string;
  progress: Progress;
}

export async function runClaude(o: ClaudeOptions): Promise<ClaudeRun> {
  const args = [
    '-p',
    o.prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    // 허용 목록(파일 수정 도구 + 검사 명령)만 묻지 않고 실행하고, 나머지는 바로 거부한다.
    // acceptEdits는 목록 밖 명령을 만나면 승인을 5분 기다렸다가 거부해서 쓰지 않는다
    '--permission-mode',
    'dontAsk',
    '--allowedTools',
    o.allowedTools.join(' '),
    '--disallowedTools',
    o.disallowedTools.join(' '),
  ];
  if (o.resume) args.push('--resume', o.resume);

  const run: ClaudeRun = { result: '', isError: false };
  const { code, stderr } = await runJsonl('claude', args, o.cwd, o.logFile, (ev) => {
    if (ev.session_id && !run.sessionId) run.sessionId = ev.session_id;
    if (ev.type === 'assistant') {
      for (const b of ev.message?.content ?? []) {
        if (b.type === 'tool_use') o.progress(describeClaudeTool(b.name, b.input));
      }
    } else if (ev.type === 'result') {
      run.result = typeof ev.result === 'string' ? ev.result : '';
      run.isError = Boolean(ev.is_error) || ev.subtype !== 'success';
      run.costUsd = ev.total_cost_usd;
      run.sessionId = ev.session_id ?? run.sessionId;
    }
  });
  if (code !== 0 && !run.result) {
    run.isError = true;
    run.result = summarize(stderr || `claude 종료 코드 ${code}`, 300);
  }
  // 데스크톱 앱 로그인과 터미널 CLI 로그인은 따로라, CLI는 한 번 따로 로그인해야 한다
  if (run.isError && /not logged in|\/login/i.test(run.result)) {
    run.result += ' → 터미널에서 `claude auth login`으로 한 번 로그인해 주세요.';
  }
  return run;
}

export type Severity = 'blocker' | 'major' | 'minor';

export interface ReviewIssue {
  severity: Severity;
  file: string;
  line: number | null;
  problem: string;
  suggestion: string;
}

export interface Review {
  verdict: 'pass' | 'changes';
  summary: string;
  issues: ReviewIssue[];
}

/** Codex가 돌려줄 리뷰 형식(구조화 출력 스키마: 모든 필드 필수, 추가 필드 금지) */
export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'issues'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'changes'] },
    summary: { type: 'string' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'file', 'line', 'problem', 'suggestion'],
        properties: {
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          file: { type: 'string' },
          line: { type: ['integer', 'null'] },
          problem: { type: 'string' },
          suggestion: { type: 'string' },
        },
      },
    },
  },
} as const;

export interface CodexOptions {
  cwd: string;
  prompt: string;
  schemaFile: string;
  outFile: string;
  logFile: string;
  progress: Progress;
}

export interface CodexRun {
  threadId?: string;
  review?: Review;
  error?: string;
}

function parseReview(text: string): Review | undefined {
  const tryParse = (s: string) => {
    try {
      const v = JSON.parse(s);
      if (v && (v.verdict === 'pass' || v.verdict === 'changes') && Array.isArray(v.issues)) return v as Review;
    } catch {
      // 아래에서 다른 방법으로 시도
    }
    return undefined;
  };
  const t = text.trim();
  return tryParse(t) ?? (t.match(/\{[\s\S]*\}/) ? tryParse(t.match(/\{[\s\S]*\}/)![0]) : undefined);
}

/** "/bin/zsh -lc 'git diff …'" → "git diff …" */
function shellCmd(c: string): string {
  const m = c.match(/^\S*\/(?:zsh|bash|sh) -lc (['"])([\s\S]*)\1$/);
  return m ? m[2] : c;
}

export async function runCodexReview(o: CodexOptions): Promise<CodexRun> {
  const args = [
    'exec',
    '--json',
    // 리뷰어는 읽기만 한다(파일을 고치지 못하게 읽기 전용 샌드박스)
    '-s',
    'read-only',
    '-C',
    o.cwd,
    '--output-schema',
    o.schemaFile,
    '-o',
    o.outFile,
    o.prompt,
  ];
  const run: CodexRun = {};
  let lastText = '';
  const { code, stderr } = await runJsonl('codex', args, o.cwd, o.logFile, (ev) => {
    // 이벤트 형식이 버전마다 조금씩 달라 넓게 받는다
    run.threadId ??= ev.thread_id ?? ev.session_id ?? ev.msg?.session_id;
    const item = ev.item ?? ev.msg;
    if (!item) return;
    if (item.type === 'command_execution' && ev.type === 'item.started') {
      o.progress(`exec  ${summarize(shellCmd(String(item.command ?? '')), 100)}`);
    } else if (item.type === 'exec_command_begin') {
      o.progress(`exec  ${summarize([].concat(item.command ?? []).join(' '), 100)}`);
    } else if (item.type === 'agent_message' && typeof item.text === 'string') {
      lastText = item.text;
    }
  });
  let out = '';
  try {
    out = fs.readFileSync(o.outFile, 'utf8');
  } catch {
    out = lastText;
  }
  run.review = parseReview(out) ?? parseReview(lastText);
  if (!run.review) run.error = summarize(code !== 0 ? stderr || `codex 종료 코드 ${code}` : '리뷰 결과를 읽지 못했어요', 300);
  return run;
}
