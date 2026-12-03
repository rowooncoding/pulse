import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RawSession, RawState } from '../types.js';
import { JsonlFollower, findAll, toMs } from '../util/jsonl.js';
import { describeClaudeTool, headline, isShortReply, pickCommand, summarize } from '../util/describe.js';

const ROOT = path.join(os.homedir(), '.claude');
const SESSIONS_DIR = path.join(ROOT, 'sessions');
const PROJECTS_DIR = path.join(ROOT, 'projects');

interface SessionFile {
  pid: number;
  sessionId: string;
  cwd: string;
  name?: string;
  status?: string;
  statusUpdatedAt?: number;
  startedAt?: number;
  updatedAt?: number;
  entrypoint?: string;
  kind?: string;
  /** 데스크톱 앱의 세션 ID(local_…). claude://code/continue?session= 딥링크에 쓴다 */
  hostSessionId?: string;
}

interface TranscriptState {
  follower: JsonlFollower;
  branch?: string;
  lastAction?: string;
  lastActionAt?: number;
  lastText?: string;
  firstPrompt?: string;
  /** 최근 프롬프트(오래된 것 → 최근, 최대 6개) */
  prompts: string[];
  fullScanned?: boolean;
}

/** 사람이 직접 입력한 프롬프트 글자만 (도구 결과·시스템 주입·첨부 이미지 표시는 제외) */
export function userText(rec: Record<string, any>): string | undefined {
  if (rec.type !== 'user' || rec.isMeta) return undefined;
  const content = rec.message?.content;
  if (typeof content === 'string') return content.startsWith('<') ? undefined : content;
  if (!Array.isArray(content) || content.some((c: any) => c?.type === 'tool_result')) return undefined;
  const text = content
    .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
    .map((c: any) => c.text as string)
    .filter((t: string) => !t.startsWith('<') && !t.startsWith('[Image'))
    .join('\n')
    .trim();
  return text || undefined;
}

/**
 * 기록을 남기지 않는 한 번짜리 실행(`claude -p … --no-session-persistence`)인지.
 * Pulse의 제목·브랜치 이름 짓기(Haiku)와 사용량 확인(/usage)이 이렇게 실행되는데, Claude Code가 이런 실행도
 * 실행 중 세션으로 등록하고 폴더 이름으로 이름을 지어("T-01", "<사용자 이름>-98") 사이드바에 잠깐 나타났다 사라졌다.
 * 프로세스 명령줄은 바뀌지 않으므로 프로세스마다 한 번만 확인한다.
 */
const throwaway = new Map<string, boolean>();
function isThrowaway(pid: number, startedAt = 0): boolean {
  // pid는 끝난 뒤 다른 프로세스가 다시 쓸 수 있어 시작 시각과 함께 기억한다
  const key = `${pid}:${startedAt}`;
  let v = throwaway.get(key);
  if (v === undefined) {
    try {
      v = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).includes('--no-session-persistence');
    } catch {
      v = false;
    }
    throwaway.set(key, v);
    if (throwaway.size > 500) throwaway.delete(throwaway.keys().next().value!);
  }
  return v;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function commandFields(prompts: string[]) {
  const c = pickCommand(prompts);
  return { prompt: c.prompt, promptReply: c.reply, promptFull: c.full, promptRaw: c.full };
}

const slug = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-');

export class ClaudeAdapter {
  private transcripts = new Map<string, TranscriptState>();
  private pathCache = new Map<string, string | null>();

  private findTranscript(sessionId: string, cwd: string): string | undefined {
    const cached = this.pathCache.get(sessionId);
    if (cached) return cached;
    const guess = path.join(PROJECTS_DIR, slug(cwd), `${sessionId}.jsonl`);
    if (fs.existsSync(guess)) {
      this.pathCache.set(sessionId, guess);
      return guess;
    }
    // 슬러그 규칙이 다를 때를 대비해 projects 아래를 한 번 찾아본다
    try {
      for (const dir of fs.readdirSync(PROJECTS_DIR)) {
        const p = path.join(PROJECTS_DIR, dir, `${sessionId}.jsonl`);
        if (fs.existsSync(p)) {
          this.pathCache.set(sessionId, p);
          return p;
        }
      }
    } catch {
      // projects 폴더가 없을 수 있다
    }
    return undefined;
  }

  private readTranscript(sessionId: string, cwd: string): TranscriptState | undefined {
    let t = this.transcripts.get(sessionId);
    if (!t) {
      const p = this.findTranscript(sessionId, cwd);
      if (!p) return undefined;
      // 마지막 프롬프트가 긴 도구 출력 뒤로 밀려나도 찾도록 끝 2MB를 읽는다
      t = { follower: new JsonlFollower(p, 2 * 1024 * 1024), prompts: [] };
      this.transcripts.set(sessionId, t);
    }
    for (const rec of t.follower.read() as Record<string, any>[]) {
      if (rec.isSidechain) continue;
      if (typeof rec.gitBranch === 'string' && rec.gitBranch) t.branch = rec.gitBranch;
      const content = rec.message?.content;
      const prompt = userText(rec);
      if (prompt) {
        if (!t.firstPrompt) t.firstPrompt = summarize(prompt, 60);
        t.prompts.push(prompt);
        if (t.prompts.length > 6) t.prompts.shift();
        t.lastText = undefined; // 새 명령이 들어오면 이전 답변 요약은 버린다
      }
      if (rec.type !== 'assistant' || !Array.isArray(content)) continue;
      for (const c of content) {
        if (c?.type === 'tool_use' && typeof c.name === 'string') {
          t.lastAction = describeClaudeTool(c.name, c.input);
          t.lastActionAt = toMs(rec.timestamp);
        } else if (c?.type === 'text' && typeof c.text === 'string' && c.text.trim()) {
          t.lastText = c.text.slice(0, 4000);
        }
      }
    }
    // 끝부분에 프롬프트가 없으면(긴 작업) 파일 전체에서 한 번만 찾아본다
    // 끝부분에 프롬프트가 없거나 짧은 대답뿐이면(원래 명령이 더 앞에 있음) 파일 전체에서 한 번만 찾아본다
    if (!t.fullScanned && (t.prompts.length === 0 || t.prompts.every(isShortReply))) {
      t.fullScanned = true;
      const all = findAll(t.follower.path, userText);
      if (all.length) t.prompts = all.slice(-6);
    }
    return t;
  }

  collect(): RawSession[] {
    let files: string[];
    try {
      files = fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    // 같은 세션을 이어 연 경우 세션 파일이 여러 개일 수 있어 가장 최근 것만 쓴다
    const bySession = new Map<string, SessionFile>();
    for (const f of files) {
      let s: SessionFile;
      try {
        s = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8'));
      } catch {
        continue;
      }
      if (!s?.sessionId || !s.cwd || typeof s.pid !== 'number') continue;
      if (!isAlive(s.pid)) continue;
      if (isThrowaway(s.pid, s.startedAt)) continue;
      const prev = bySession.get(s.sessionId);
      const at = (x: SessionFile) => x.statusUpdatedAt ?? x.updatedAt ?? 0;
      if (!prev || at(s) > at(prev)) bySession.set(s.sessionId, s);
    }

    const out: RawSession[] = [];
    const live = new Set<string>();
    for (const s of bySession.values()) {
      live.add(s.sessionId);

      const t = this.readTranscript(s.sessionId, s.cwd);
      const statusAt = s.statusUpdatedAt ?? s.updatedAt ?? s.startedAt ?? Date.now();
      let state: RawState;
      switch (s.status) {
        case 'busy':
          state = 'running';
          break;
        case 'idle':
          // 시작 직후의 idle은 "완료"가 아니다
          state = s.startedAt && statusAt - s.startedAt < 3000 ? 'idle' : 'completed';
          break;
        case undefined:
          state = 'idle';
          break;
        default:
          // busy/idle 외의 값(권한 요청 등)은 입력 대기로 본다
          state = 'waiting';
      }

      const desktop = !!s.entrypoint?.includes('desktop');
      const host = s.hostSessionId && /^local_[A-Za-z0-9-]{1,64}$/.test(s.hostSessionId) ? s.hostSessionId : undefined;
      out.push({
        tool: 'claude',
        id: s.sessionId,
        pid: s.pid,
        link: desktop && host ? `claude://code/continue?session=${host}` : undefined,
        hostId: host,
        title: s.name || t?.firstPrompt || path.basename(s.cwd),
        cwd: s.cwd,
        branch: t?.branch && t.branch !== 'HEAD' ? t.branch : undefined,
        surface: desktop ? 'desktop' : 'cli',
        state,
        stateSince: statusAt,
        lastActivityAt: Math.max(s.updatedAt ?? 0, t?.lastActionAt ?? 0, t?.follower.mtimeMs ?? 0, statusAt),
        lastAction: t?.lastAction,
        lastMessage: t?.lastText ? summarize(t.lastText, 160) : undefined,
        ...commandFields(t?.prompts ?? []),
        messageRaw: t?.lastText,
        summary: headline(t?.lastText),
      });
    }
    for (const id of this.transcripts.keys()) if (!live.has(id)) this.transcripts.delete(id);
    return out;
  }
}
