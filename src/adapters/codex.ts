import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RawSession, RawState } from '../types.js';
import { JsonlFollower, findAll, readFirstJsonLine, toMs } from '../util/jsonl.js';
import { describeCodexTool, headline, isShortReply, pickCommand, summarize } from '../util/describe.js';

const ROOT = path.join(os.homedir(), '.codex');
const SESSIONS_DIR = path.join(ROOT, 'sessions');
const INDEX_FILE = path.join(ROOT, 'session_index.jsonl');
const HISTORY_FILE = path.join(ROOT, 'history.jsonl');

/** 실행 중인데 이 시간 넘게 파일이 조용하면 "응답 없음" */
const STALE_MS = 10 * 60_000;
/** 턴 경계 이벤트를 못 찾았을 때 최근 쓰기만으로 실행 중이라 볼 시간 */
const RECENT_WRITE_MS = 2 * 60_000;
const RESCAN_MS = 10_000;

const ID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

interface Thread {
  id: string;
  follower: JsonlFollower;
  metaRead: boolean;
  cwd?: string;
  originator?: string;
  parentId?: string;
  isSubagent: boolean;
  boundary?: 'started' | 'completed' | 'aborted';
  boundaryAt?: number;
  lastAction?: string;
  lastMessage?: string;
  /** 최근 프롬프트(오래된 것 → 최근, 최대 6개) */
  prompts: string[];
  fullScanned?: boolean;
  tokens?: number;
}

/** rollout 한 줄에서 사용자가 입력한 프롬프트 글자 */
export function codexUserText(rec: Record<string, any>): string | undefined {
  const item = rec.type === 'event_msg' && rec.payload?.type === 'item_completed' ? rec.payload.item : undefined;
  if (item?.type !== 'UserMessage' || !Array.isArray(item.content)) return undefined;
  const text = item.content
    .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
    .map((c: any) => c.text as string)
    .join('\n')
    .trim();
  return text || undefined;
}

function walk(dir: string, out: string[]) {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.jsonl')) out.push(p);
  }
}

export class CodexAdapter {
  private threads = new Map<string, Thread>();
  private files: { path: string; mtimeMs: number }[] = [];
  private lastScan = 0;
  private names = new Map<string, string>();
  private indexMtime = 0;
  /** 스레드별 마지막 프롬프트(rollout 끝부분에서 못 찾을 때 대신 쓴다) */
  private history = new Map<string, string[]>();
  private historyFollower = new JsonlFollower(HISTORY_FILE, 4 * 1024 * 1024);

  constructor(public windowMs: number) {}

  private readIndex() {
    let st: fs.Stats;
    try {
      st = fs.statSync(INDEX_FILE);
    } catch {
      return;
    }
    if (st.mtimeMs === this.indexMtime) return;
    this.indexMtime = st.mtimeMs;
    const names = new Map<string, string>();
    for (const line of fs.readFileSync(INDEX_FILE, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const r = JSON.parse(line);
        if (r.id && r.thread_name) names.set(r.id, r.thread_name);
      } catch {
        // 무시
      }
    }
    this.names = names;
  }

  private readHistory() {
    for (const r of this.historyFollower.read() as Record<string, any>[]) {
      if (typeof r.session_id === 'string' && typeof r.text === 'string') {
        const list = this.history.get(r.session_id) ?? [];
        list.push(r.text);
        if (list.length > 6) list.shift();
        this.history.set(r.session_id, list);
      }
    }
  }

  private scan(now: number) {
    if (now - this.lastScan < RESCAN_MS && this.files.length) return;
    this.lastScan = now;
    const paths: string[] = [];
    walk(SESSIONS_DIR, paths);
    this.files = [];
    for (const p of paths) {
      try {
        this.files.push({ path: p, mtimeMs: fs.statSync(p).mtimeMs });
      } catch {
        // 사라진 파일
      }
    }
  }

  private update(t: Thread) {
    if (!t.metaRead) {
      t.metaRead = true;
      const first = readFirstJsonLine(t.follower.path) as Record<string, any> | undefined;
      const meta = first?.type === 'session_meta' ? first.payload : undefined;
      if (meta) {
        t.cwd = meta.cwd;
        t.originator = meta.originator;
        t.parentId = meta.source?.subagent?.thread_spawn?.parent_thread_id;
        t.isSubagent = meta.thread_source === 'subagent' || !!t.parentId;
      }
    }
    for (const rec of t.follower.read() as Record<string, any>[]) {
      const p = rec.payload ?? {};
      const at = toMs(rec.timestamp);
      if (rec.type === 'event_msg') {
        switch (p.type) {
          case 'task_started':
            t.boundary = 'started';
            t.boundaryAt = at;
            t.lastAction = undefined;
            break;
          case 'task_complete':
            t.boundary = 'completed';
            t.boundaryAt = at;
            if (typeof p.last_agent_message === 'string') t.lastMessage = p.last_agent_message.slice(0, 4000);
            break;
          case 'item_completed': {
            const text = codexUserText(rec);
            if (text) {
              t.prompts.push(text);
              if (t.prompts.length > 6) t.prompts.shift();
              t.lastMessage = undefined; // 새 명령이 들어오면 이전 답변 요약은 버린다
            }
            break;
          }
          case 'turn_aborted':
            t.boundary = 'aborted';
            t.boundaryAt = at;
            break;
          case 'token_count': {
            const total = p.info?.total_token_usage?.total_tokens;
            if (typeof total === 'number') t.tokens = total;
            break;
          }
        }
      } else if (rec.type === 'turn_context' && typeof p.cwd === 'string') {
        t.cwd = p.cwd;
      } else if (rec.type === 'response_item') {
        if (p.type === 'custom_tool_call' && p.name) t.lastAction = describeCodexTool(p.name, p.input);
        else if (p.type === 'function_call' && p.name) t.lastAction = describeCodexTool(p.name, p.arguments);
        else if (p.type === 'local_shell_call') t.lastAction = describeCodexTool('shell', p.action);
      }
    }
  }

  collect(): RawSession[] {
    const now = Date.now();
    this.readIndex();
    this.readHistory();
    this.scan(now);

    // 같은 스레드가 여러 rollout 파일에 있을 수 있어 가장 최근 파일만 쓴다
    const latest = new Map<string, { path: string; mtimeMs: number }>();
    for (const f of this.files) {
      if (now - f.mtimeMs > this.windowMs) continue;
      const m = f.path.match(ID_RE);
      if (!m) continue;
      const prev = latest.get(m[1]);
      if (!prev || f.mtimeMs > prev.mtimeMs) latest.set(m[1], f);
    }

    const active: Thread[] = [];
    for (const [id, f] of latest) {
      let t = this.threads.get(id);
      if (!t || t.follower.path !== f.path) {
        t = { id, follower: new JsonlFollower(f.path, 512 * 1024), metaRead: false, isSubagent: false, prompts: [] };
        this.threads.set(id, t);
      }
      this.update(t);
      active.push(t);
    }

    for (const t of active) {
      if (!t.isSubagent && !t.fullScanned && (t.prompts.length === 0 || t.prompts.every(isShortReply))) {
        t.fullScanned = true;
        const all = findAll(t.follower.path, codexUserText);
        if (all.length) t.prompts = all.slice(-6);
      }
    }

    const stateOf = (t: Thread): { state: RawState; since: number } => {
      const mtime = t.follower.mtimeMs;
      if (t.boundary === 'started') {
        return { state: now - mtime > STALE_MS ? 'stale' : 'running', since: t.boundaryAt ?? mtime };
      }
      if (t.boundary === 'completed') return { state: 'completed', since: t.boundaryAt ?? mtime };
      if (t.boundary === 'aborted') return { state: 'aborted', since: t.boundaryAt ?? mtime };
      // 끝부분에서 턴 경계를 못 찾음: 최근에 쓰였으면 실행 중으로 추정
      return now - mtime < RECENT_WRITE_MS ? { state: 'running', since: mtime } : { state: 'idle', since: mtime };
    };

    const runningSubs = new Map<string, number>();
    for (const t of active) {
      if (t.isSubagent && t.parentId && stateOf(t).state === 'running') {
        runningSubs.set(t.parentId, (runningSubs.get(t.parentId) ?? 0) + 1);
      }
    }

    const out: RawSession[] = [];
    for (const t of active) {
      if (t.isSubagent) continue;
      const { state, since } = stateOf(t);
      const cwd = t.cwd ?? os.homedir();
      out.push({
        tool: 'codex',
        id: t.id,
        title: this.names.get(t.id) ?? (t.lastMessage ? summarize(t.lastMessage, 40) : path.basename(cwd)),
        ...(() => {
          const c = pickCommand(t.prompts.length ? t.prompts : this.history.get(t.id) ?? []);
          return { prompt: c.prompt, promptReply: c.reply, promptFull: c.full, promptRaw: c.full };
        })(),
        messageRaw: t.lastMessage,
        summary: headline(t.lastMessage),
        cwd,
        surface: t.originator?.toLowerCase().includes('desktop') ? 'desktop' : 'cli',
        state,
        stateSince: since,
        lastActivityAt: t.follower.mtimeMs,
        lastAction: t.lastAction,
        lastMessage: t.lastMessage ? summarize(t.lastMessage, 160) : undefined,
        tokens: t.tokens,
        subagents: runningSubs.get(t.id),
        link: `codex://threads/${t.id}`,
      });
    }
    return out;
  }
}
