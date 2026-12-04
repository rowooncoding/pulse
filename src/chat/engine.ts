// 채팅 엔진: Claude Code·Codex와 대화하고, 한 대화 안에서 다른 에이전트에게 작업을 넘긴다.
// - 대화는 ~/.ai-status/chats/<ID>.json 에 저장한다.
// - 한 턴(사용자 메시지 1개 → 에이전트 답변 1개)마다 CLI를 헤드리스로 실행한다.
//   Claude: claude -p … --output-format stream-json --include-partial-messages [--resume <세션>]
//   Codex:  codex exec --json … / codex exec resume <스레드> --json …
// - 같은 대화에서 에이전트별 세션을 기억해 두므로, 이어서 말하면 그 에이전트는 앞 대화를 기억한다.
// - 넘기기: 앞 에이전트의 요청·답변·변경 상태를 정리한 지시문으로 다른 에이전트의 턴을 시작한다.
import { guessType, suggestBranch, suggestTitle } from './naming.js';
import { ATTACH_DIR, attachmentPath, claudeImageBlock, fileInfo, filesNote, foldersNote, removeFile, type LinkedFolder } from './attachments.js';
import { readGitStatus, type GitStatus } from './gitStatus.js';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ALLOWED, DISALLOWED } from '../flow/review-flow.js';
import { describeClaudeTool, summarize } from '../util/describe.js';
import { codexRollout, importHistory } from './history.js';
import { JsonlFollower } from '../util/jsonl.js';
import { describeCodexTool } from '../util/describe.js';
import { recordClaudeSkills } from './skills.js';

export type AgentName = 'claude' | 'codex';
export type Permission = 'read' | 'edit' | 'full';
export type HandoffMode = 'review' | 'continue';

export type Part = { type: 'text'; text: string } | { type: 'tool'; label: string };

export interface ChatItem {
  id: string;
  kind: 'user' | 'agent' | 'handoff' | 'notice' | 'child';
  /** child: 하위 대화 알림(만들어짐·답변 끝) */
  childId?: string;
  childTitle?: string;
  at: number;
  agent?: AgentName;
  /** user·notice 글 */
  text?: string;
  /** agent 답변: 글과 도구 사용이 순서대로 */
  parts?: Part[];
  status?: 'running' | 'done' | 'error' | 'stopped';
  error?: string;
  endedAt?: number;
  costUsd?: number;
  /** 답한 모델 */
  model?: string;
  /** handoff */
  from?: AgentName;
  to?: AgentName;
  mode?: HandoffMode;
  note?: string;
  /** handoff: 실제로 보낸 지시문(펼쳐 보기용) */
  prompt?: string;
  /** 다른 앱 기록에서 가져온 항목 */
  imported?: boolean;
  /** user: 답변 도중에 바로 보낸 말(그 답변에 끼워 넣었다) */
  steer?: boolean;
  /** user: 함께 보낸 사진(attachments 아이디) */
  images?: string[];
  /** user: 함께 보낸 파일 */
  files?: AttFile[];
  /** user: 연결한 폴더(복사하지 않은 원래 폴더) */
  folders?: LinkedFolder[];
}

/** 함께 보낸 파일(화면에 이름·크기를 보이고, 누르면 Finder에서 위치를 연다) */
export interface AttFile {
  id: string;
  name: string;
  size: number;
  path: string;
}

/** 답변이 끝나면 보낼 말(⌘Enter로 대기) */
export interface QueuedMsg {
  id: string;
  at: number;
  text: string;
  agent: AgentName;
  permission: Permission;
  model?: string;
  chrome?: boolean;
  viaApp?: boolean;
  /** 지금 답변을 멈추고 바로 보낼 말(Codex처럼 끼워 넣을 수 없는 경우) */
  now?: boolean;
  images?: string[];
  files?: string[];
  folders?: LinkedFolder[];
}

type SendOpts = { agent: AgentName; text: string; permission: Permission; prompt?: string; model?: string; chrome?: boolean; viaApp?: boolean; images?: string[]; files?: string[]; folders?: LinkedFolder[] };

/** 사진만 보내고 글이 없을 때 에이전트에 보낼 말 */
const IMAGE_ONLY_PROMPT = '첨부한 사진을 봐 주세요.';
const FILE_ONLY_PROMPT = '첨부한 파일을 봐 주세요.';
const FOLDER_ONLY_PROMPT = '연결한 폴더를 봐 주세요.';

/** 글 없이 첨부만 보냈을 때 에이전트에 보낼 말 */
function onlyPrompt(images?: string[], files?: unknown[], folders?: unknown[]): string {
  if (images?.length) return IMAGE_ONLY_PROMPT;
  if (files?.length) return FILE_ONLY_PROMPT;
  return folders?.length ? FOLDER_ONLY_PROMPT : FILE_ONLY_PROMPT;
}

/** 파일 아이디 → 정보(없어진 파일은 뺀다) */
function resolveFiles(ids?: string[]): AttFile[] {
  return (ids ?? []).map((id) => fileInfo(id)).filter((f): f is AttFile => Boolean(f));
}

export interface Chat {
  id: string;
  title: string;
  cwd: string;
  project: string;
  createdAt: number;
  updatedAt: number;
  /** 마지막으로 고른 에이전트와 권한(입력칸 기본값) */
  agent: AgentName;
  permission: Permission;
  claudeSession?: string;
  /** 이 대화에 연결한 폴더(Claude가 다음 턴에도 읽을 수 있게 --add-dir로 열어 둔다) */
  linkedFolders?: string[];
  codexThread?: string;
  /** 다른 앱에서 시작한 세션을 이어받았으면 그 출처 */
  source?: { tool: AgentName; id: string };
  /** 워크트리에서 작업하는 대화: 원래 저장소와 대화 전용 브랜치(cwd는 워크트리 경로) */
  repo?: string;
  branch?: string;
  /** 워크트리를 만든 커밋과 그때의 브랜치(변경 비교 기준) */
  base?: { sha: string; branch: string };
  /** 하위 대화면 부모 대화 ID */
  parentId?: string;
  /** 첫 턴에 부모 에이전트 세션을 갈라(fork) 시작한다 */
  fork?: { agent: AgentName; session: string };
  /** 부모 대화에 남긴 이 하위 대화의 카드(답변이 끝날 때마다 고쳐 쓴다) */
  parentCard?: string;
  /** 에이전트별로 고른 모델(빈 값이면 각 도구 설정의 기본 모델) */
  models?: Partial<Record<AgentName, string>>;
  /** 보관함으로 옮긴 대화 */
  archived?: boolean;
  /** Claude 실행에 Chrome 제어(--chrome)를 켠다 */
  chrome?: boolean;
  /** Codex 메시지를 Codex 앱으로 보내 앱이 답하게 한다(앱의 브라우저·컴퓨터 유즈를 쓸 수 있음) */
  viaApp?: boolean;
  /** 폴더 없이 시작한 대화(빈 작업 공간에서 작업) */
  scratch?: boolean;
  /** 사이드 채팅: 부모 대화를 갈라 따로 묻는 숨은 대화(목록에 안 보이고, 부모에 알림을 남기지 않는다) */
  side?: boolean;
  /** 이 대화의 사이드 채팅 ID */
  sideId?: string;
  /** 답변이 끝나면 차례로 보낼 말 */
  queue?: QueuedMsg[];
  items: ChatItem[];
}

export interface ChatMeta {
  id: string;
  title: string;
  cwd: string;
  project: string;
  updatedAt: number;
  agent: AgentName;
  /** 마지막 답변 에이전트 */
  lastAgent?: AgentName;
  /** 이 대화에서 답한 에이전트(처음 쓴 순서) */
  agents: AgentName[];
  running: boolean;
  /** 마지막 답변 상태 */
  lastStatus?: ChatItem['status'];
  preview?: string;
  source?: Chat['source'];
  /** 워크트리에서 작업하면 그 브랜치 */
  branch?: string;
  parentId?: string;
  archived?: boolean;
  scratch?: boolean;
  /** 이 대화 전용 워크트리가 있는지 */
  worktree?: boolean;
  /** 답변이 끝나면 보낼 말 */
  queue?: QueuedMsg[];
}

const CHAT_DIR = path.join(os.homedir(), '.ai-status', 'chats');
const WORKTREE_DIR = path.join(os.homedir(), '.ai-status', 'worktrees');
/** 이 대화를 위해 만든 워크트리인지(~/.ai-status/worktrees/<프로젝트>/<대화ID>). 부모 워크트리를 함께 쓰는 하위 대화는 아니다 */
function ownsWorktree(c: { id: string; cwd: string; repo?: string; branch?: string }): boolean {
  return Boolean(c.repo && c.branch) && path.basename(c.cwd) === c.id && path.dirname(path.dirname(c.cwd)) === WORKTREE_DIR;
}
/** 폴더 없이 시작한 대화의 빈 작업 공간: ~/.ai-status/scratch/<날짜>/<대화ID> */
const SCRATCH_DIR = path.join(os.homedir(), '.ai-status', 'scratch');
/** 화면에서 "폴더 없이"를 고르면 오는 값 */
export const SCRATCH = '__scratch__';
export const AGENT_NAME: Record<AgentName, string> = { claude: 'Claude Code', codex: 'Codex' };

const rid = () => crypto.randomBytes(4).toString('hex');

/** 메뉴바 앱에서 띄우면 PATH가 짧아 nvm에 설치한 claude를 못 찾는다 */
function agentEnv(): NodeJS.ProcessEnv {
  const PATH = [path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? '/usr/bin:/bin'].join(':');
  return { ...process.env, PATH };
}

/** Chrome 제어(Claude in Chrome): 읽기 전용에서는 보기·찾기·탭 열기만, 수정 허용부터는 전부(클릭·입력 포함) */
const CHROME_READ = [
  'tabs_context_mcp', 'tabs_create_mcp', 'navigate', 'read_page', 'get_page_text', 'find', 'read_console_messages', 'read_network_requests',
].map((t) => `mcp__claude-in-chrome__${t}`);

/** 권한 단계별 Claude 옵션 */
function claudePermArgs(p: Permission, chrome = false): string[] {
  if (p === 'full') return ['--permission-mode', 'bypassPermissions'];
  const read = [
    'Read', 'Glob', 'Grep', 'TodoWrite', 'WebSearch', 'WebFetch',
    'Bash(git status*)', 'Bash(git diff*)', 'Bash(git log*)', 'Bash(git show*)', 'Bash(ls*)',
  ];
  const allowed = p === 'read' ? [...read] : [...new Set([...read, ...ALLOWED, 'Task', 'Agent'])];
  if (chrome) allowed.push(...(p === 'read' ? CHROME_READ : ['mcp__claude-in-chrome']));
  // dontAsk: 허용 목록 밖은 묻지 않고 바로 거부(acceptEdits는 승인을 5분 기다린다)
  return ['--permission-mode', 'dontAsk', '--allowedTools', allowed.join(' '), '--disallowedTools', DISALLOWED.join(' ')];
}

/** 권한 단계별 Codex 샌드박스 */
const CODEX_SANDBOX: Record<Permission, string> = { read: 'read-only', edit: 'workspace-write', full: 'danger-full-access' };

function shellCmd(c: string): string {
  const m = c.match(/^\S*\/(?:zsh|bash|sh) -lc (['"])([\s\S]*)\1$/);
  return m ? m[2] : c;
}

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
  } catch {
    return '';
  }
}

/**
 * 다른 프로그램(Claude 데스크톱 앱, 터미널의 claude)이 이 Claude 세션을 열어 두고 있는지.
 * 열어 둔 쪽은 대화를 메모리에 들고 있어서, 여기서 같은 세션에 이어 쓰면 두 쪽의 맥락이 어긋난다.
 * ~/.claude/sessions/<pid>.json 중 이 세션 ID를 가진 살아 있는 프로세스가 있으면 열려 있는 것으로 본다.
 */
function claudeSessionHeldElsewhere(sessionId: string, ownPids: Set<number>): boolean {
  const dir = path.join(os.homedir(), '.claude', 'sessions');
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const s = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (s.sessionId !== sessionId || typeof s.pid !== 'number' || ownPids.has(s.pid)) continue;
      try {
        process.kill(s.pid, 0);
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EPERM') return true;
      }
    } catch {
      // 쓰는 중인 파일은 넘어간다
    }
  }
  return false;
}

/** Codex 앱(ChatGPT 앱)의 앱 ID */
const CODEX_APP_ID = 'com.openai.codex';

/** 지금 맨 앞에 있는 앱의 ID와 종류(권한 없이 쓸 수 있는 lsappinfo로 읽는다). 종류: Foreground(창 있는 일반 앱)·UIElement(메뉴바 앱) */
function frontApp(): Promise<{ id?: string; type?: string }> {
  return new Promise((resolve) => {
    execFile('lsappinfo', ['front'], { timeout: 3000 }, (e, asn) => {
      const id = String(asn ?? '').trim();
      if (e || !id) return resolve({});
      execFile('lsappinfo', ['info', id], { timeout: 3000 }, (e2, out) => {
        const s = String(out ?? '');
        resolve(e2 ? {} : { id: s.match(/bundleID="([^"]+)"/)?.[1], type: s.match(/type="([^"]+)"/)?.[1] });
      });
    });
  });
}

export function agentText(item: ChatItem): string {
  return (item.parts ?? []).flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n\n').trim();
}

export class ChatManager extends EventEmitter {
  private chats = new Map<string, Chat>();
  private procs = new Map<string, ChildProcess>();
  /** 실행 중인 Claude 턴에 말을 끼워 넣는 함수(표준 입력이 열려 있는 동안) */
  private inputs = new Map<string, { agent: AgentName; inject: (text: string, images?: string[], files?: AttFile[], folders?: LinkedFolder[]) => void }>();
  /** 사용자가 멈춘 프로세스. Claude CLI는 멈춤 신호를 받으면 스스로 종료 코드 143으로 끝나서, 신호만 보고는 '멈춤'인지 알 수 없다 */
  private stopped = new WeakSet<ChildProcess>();
  /** Codex 앱으로 보낸 턴: 세션 기록을 따라 읽는 중(멈출 때 쓰는 함수) */
  private watchers = new Map<string, () => void>();
  private saveTimers = new Map<string, NodeJS.Timeout>();
  private emitTimers = new Map<string, NodeJS.Timeout>();

  constructor() {
    super();
    // 답변이 끝나면 대기열의 다음 말을 보낸다
    this.on('turnEnd', ({ chatId, item }: { chatId: string; item: ChatItem }) => setImmediate(() => this.drain(chatId, item.status)));
    fs.mkdirSync(CHAT_DIR, { recursive: true });
    for (const f of fs.readdirSync(CHAT_DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        const c: Chat = JSON.parse(fs.readFileSync(path.join(CHAT_DIR, f), 'utf8'));
        // 앱이 꺼질 때 돌던 턴은 중단으로 남긴다
        for (const it of c.items) if (it.status === 'running') it.status = 'stopped';
        this.chats.set(c.id, c);
      } catch {
        // 깨진 파일은 건너뛴다
      }
    }
  }

  /** 사용량 집계용 전체 대화 */
  all(): Chat[] {
    return [...this.chats.values()];
  }

  /** 모든 대화에 연결한 폴더(Finder에서 열기를 허용할 경로) */
  linkedFolders(): string[] {
    return [...this.chats.values()].flatMap((c) => c.linkedFolders ?? []);
  }

  list(): ChatMeta[] {
    return [...this.chats.values()]
      .filter((c) => !c.side)
      .map((c) => {
        const last = [...c.items].reverse().find((i) => i.kind === 'agent');
        const lastUser = [...c.items].reverse().find((i) => i.kind === 'user');
        return {
          id: c.id,
          title: c.title,
          cwd: c.cwd,
          project: c.project,
          updatedAt: c.updatedAt,
          agent: c.agent,
          lastAgent: last?.agent,
          agents: [...new Set(c.items.flatMap((i) => (i.kind === 'agent' && i.agent ? [i.agent] : [])))],
          running: this.procs.has(c.id) || this.watchers.has(c.id),
          lastStatus: last?.status,
          preview: last ? summarize(agentText(last), 90) : lastUser?.text?.slice(0, 90),
          source: c.source,
          branch: c.branch,
          parentId: c.parentId,
          archived: c.archived,
          scratch: c.scratch,
          worktree: ownsWorktree(c),
          queue: c.queue?.length ? c.queue : undefined,
        };
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 오른쪽 작업 패널: 대화가 작업하는 폴더의 브랜치 상태와 변경 내용 */
  gitStatus(id: string): Promise<GitStatus> {
    const c = this.chats.get(id);
    if (!c) throw new Error('대화를 찾지 못했어요');
    // 전용 워크트리(부모의 워크트리를 함께 쓰는 하위 대화 포함)면 브랜치를 만든 시점부터 비교한다
    const inWorktree = path.dirname(path.dirname(c.cwd)) === WORKTREE_DIR;
    const base = c.base ?? (c.parentId ? this.chats.get(c.parentId)?.base : undefined);
    return readGitStatus(c.cwd, { ownWorktree: inWorktree, base: inWorktree ? base : undefined });
  }

  get(id: string): Chat | undefined {
    return this.chats.get(id);
  }

  isRunning(id: string): boolean {
    return this.procs.has(id) || this.watchers.has(id);
  }

  /** 다른 앱 세션(Claude·Codex)과 이미 연결된 대화 */
  findBySource(tool: AgentName, id: string): Chat | undefined {
    return [...this.chats.values()].find(
      (c) => (c.source?.tool === tool && c.source.id === id) || (tool === 'claude' ? c.claudeSession === id : c.codexThread === id),
    );
  }

  private touch(c: Chat) {
    c.updatedAt = Date.now();
    clearTimeout(this.saveTimers.get(c.id));
    this.saveTimers.set(
      c.id,
      setTimeout(() => {
        this.saveTimers.delete(c.id);
        // 지운 대화는 다시 쓰지 않는다(지운 직후 저장 예약이 실행되면 파일이 되살아나던 문제)
        if (this.chats.get(c.id) !== c) return;
        fs.writeFileSync(path.join(CHAT_DIR, `${c.id}.json`), JSON.stringify(c));
      }, 400),
    );
  }

  /** 화면에 바뀐 항목을 알린다(답변이 흐르는 동안은 0.1초에 한 번만) */
  private emitItem(c: Chat, item: ChatItem, immediate = false) {
    this.touch(c);
    const key = `${c.id}:${item.id}`;
    const fire = () => {
      this.emitTimers.delete(key);
      this.emit('item', { chatId: c.id, item });
      this.emit('list');
    };
    if (immediate) {
      clearTimeout(this.emitTimers.get(key));
      fire();
    } else if (!this.emitTimers.has(key)) {
      this.emitTimers.set(key, setTimeout(fire, 100));
    }
  }

  private push(c: Chat, item: ChatItem) {
    c.items.push(item);
    this.emitItem(c, item, true);
  }

  create(o: { cwd: string; agent: AgentName; permission: Permission; text: string; worktree?: boolean; model?: string; chrome?: boolean; viaApp?: boolean; images?: string[]; files?: string[]; folders?: LinkedFolder[] }): Chat {
    const id = `c${Date.now().toString(36)}${rid()}`;
    const c: Chat = {
      id,
      title: summarize(o.text, 50) || (o.images?.length ? '사진' : o.files?.length ? (fileInfo(o.files[0])?.name ?? '파일') : (o.folders?.[0]?.name ?? '폴더')),
      cwd: o.cwd,
      project: path.basename(o.cwd),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      agent: o.agent,
      permission: o.permission,
      items: [],
    };
    if (o.cwd === SCRATCH) {
      // 폴더 없이: 대화마다 빈 작업 공간을 만든다(git 저장소가 아니라 워크트리는 쓰지 않는다)
      const day = new Date().toISOString().slice(0, 10);
      c.cwd = path.join(SCRATCH_DIR, day, id);
      fs.mkdirSync(c.cwd, { recursive: true });
      c.project = '빈 작업 공간';
      c.scratch = true;
      c.items.push({
        id: rid(),
        kind: 'notice',
        at: Date.now(),
        text: `폴더 없이 시작한 대화예요. 빈 작업 공간(${c.cwd.replace(os.homedir(), '~')})에서 작업해요. 만든 파일은 여기에 남아요.`,
      });
    } else if (o.worktree) this.makeWorktree(c, o.cwd, o.text);
    this.chats.set(c.id, c);
    this.send(c.id, o);
    void this.nameTitle(c, o.text);
    return c;
  }

  /**
   * 대화 전용 워크트리: from 폴더(원래 저장소 또는 부모 워크트리)의 마지막 커밋에서 새 브랜치로 작업한다.
   * 브랜치는 먼저 임시 이름(feature/<대화ID> 또는 fix/<대화ID>)으로 만들고, 첫 메시지를 보고 지은 이름으로 곧 바꾼다.
   */
  private makeWorktree(c: Chat, from: string, text: string) {
    const top = git(from, ['rev-parse', '--show-toplevel']);
    if (!top) throw new Error('git 저장소가 아니라 워크트리를 만들 수 없어요');
    const dirty = git(top, ['status', '--porcelain']);
    const head = git(top, ['rev-parse', '--abbrev-ref', 'HEAD']);
    // 원래 저장소(워크트리라면 그 본체)
    const common = git(top, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const root = common && path.basename(common) === '.git' ? path.dirname(common) : top;
    c.repo = root;
    c.project = path.basename(root);
    c.branch = `${guessType(text)}/${c.id}`;
    c.base = { sha: git(top, ['rev-parse', 'HEAD']), branch: head };
    c.cwd = path.join(WORKTREE_DIR, c.project, c.id);
    fs.mkdirSync(path.dirname(c.cwd), { recursive: true });
    try {
      execFileSync('git', ['-C', top, 'worktree', 'add', '-b', c.branch, c.cwd, 'HEAD'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
    } catch (e) {
      const msg = (e as { stderr?: Buffer }).stderr?.toString().trim();
      throw new Error(`워크트리를 만들지 못했어요: ${msg || String(e)}`);
    }
    const noticeText = (naming: boolean) =>
      `워크트리에서 작업해요 · 브랜치 ${c.branch}${naming ? ' (이름 정하는 중…)' : ''} · ${head}의 마지막 커밋에서 시작${dirty ? ' · 시작한 폴더의 커밋하지 않은 변경은 포함되지 않아요' : ''}`;
    const notice: ChatItem = { id: rid(), kind: 'notice', at: Date.now(), text: noticeText(true) };
    c.items.push(notice);
    void this.nameBranch(c, text).finally(() => {
      if (this.chats.get(c.id) !== c) return;
      notice.text = noticeText(false);
      this.emitItem(c, notice, true);
    });
  }

  /** 첫 메시지로 지은 이름(feature/… · fix/…)으로 임시 브랜치를 바꾼다. 같은 이름이 있으면 -2, -3…을 붙인다 */
  private async nameBranch(c: Chat, text: string) {
    const temp = c.branch;
    const got = await suggestBranch(text, agentEnv());
    if (!got || !c.repo || c.branch !== temp || this.chats.get(c.id) !== c) return;
    const base = `${got.type}/${got.slug}`;
    let name = base;
    for (let i = 2; i < 50 && git(c.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]); i++) name = `${base}-${i}`;
    if (git(c.repo, ['check-ref-format', '--branch', name]) !== name) return;
    try {
      execFileSync('git', ['-C', c.cwd, 'branch', '-m', temp!, name], { stdio: 'ignore', timeout: 10_000 });
      c.branch = name;
      this.touch(c);
      this.emit('list');
    } catch {
      // 바꾸지 못하면 임시 이름을 그대로 쓴다
    }
  }

  /**
   * 하위 대화: 부모 대화에서 갈라져 나와 일을 따로 맡는다.
   * 같은 폴더면 부모 에이전트 세션을 그대로 갈라(fork, 전체 맥락), 워크트리면 부모 대화 요약을 함께 보낸다.
   * 하위 대화의 답변이 끝날 때마다 부모 대화에 알림 카드를 남긴다.
   */
  spawnChild(parentId: string, o: { agent: AgentName; text: string; permission: Permission; worktree?: boolean; model?: string; chrome?: boolean }): Chat {
    const parent = this.chats.get(parentId);
    if (!parent) throw new Error('부모 대화를 찾지 못했어요');
    const id = `c${Date.now().toString(36)}${rid()}`;
    const c: Chat = {
      id,
      title: summarize(o.text, 50),
      cwd: parent.cwd,
      project: parent.project,
      repo: parent.repo,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      agent: o.agent,
      permission: o.permission,
      parentId,
      items: [],
    };
    // 폴더 없이 시작한 대화는 git 저장소가 아니라 워크트리 없이 같은 작업 공간을 쓴다
    if (parent.scratch) o = { ...o, worktree: false };
    c.scratch = parent.scratch;
    if (o.worktree) this.makeWorktree(c, parent.cwd, o.text);
    else c.branch = parent.branch;
    const parentSession = o.agent === 'claude' ? parent.claudeSession : parent.codexThread;
    const native = !o.worktree && Boolean(parentSession);
    if (native) c.fork = { agent: o.agent, session: parentSession! };
    c.items.push({
      id: rid(),
      kind: 'notice',
      at: Date.now(),
      text: `‘${parent.title}’에서 갈라진 하위 대화예요 · ${native ? `부모의 ${AGENT_NAME[o.agent]} 대화를 그대로 이어받았어요` : '부모 대화 요약을 함께 보냈어요'}`,
    });
    this.chats.set(c.id, c);
    const card: ChatItem = { id: rid(), kind: 'child', at: Date.now(), agent: o.agent, childId: c.id, childTitle: c.title, status: 'running', text: o.text };
    c.parentCard = card.id;
    this.push(parent, card);
    const prompt = native
      ? `[이 대화는 앞 대화에서 갈라져 나온 하위 대화예요. 앞 맥락을 참고해서 아래 일만 맡아 주세요]\n\n${o.text}`
      : this.childContext(parent, o.text);
    this.send(c.id, { ...o, prompt });
    void this.nameTitle(c, o.text);
    return c;
  }

  /**
   * 첫 메시지를 보고 지은 짧은 제목으로 바꾼다(그 사이 사용자가 이름을 바꿨으면 두지 않는다).
   * 짧은 한 줄이면 그대로 써도 읽기 좋아서 모델을 부르지 않는다.
   */
  private async nameTitle(c: Chat, text: string, force = false): Promise<boolean> {
    const plain = text.trim();
    if (!force && plain.length <= 20 && !plain.includes('\n')) return false;
    const before = c.title;
    const got = await suggestTitle(plain, agentEnv());
    if (!got || this.chats.get(c.id) !== c || c.title !== before) return false;
    c.title = got;
    this.touch(c);
    this.emit('list');
    // 부모 대화에 남긴 하위 대화 카드의 제목도 맞춘다
    const parent = c.parentId ? this.chats.get(c.parentId) : undefined;
    const card = parent?.items.find((i) => i.id === c.parentCard);
    if (parent && card) {
      card.childTitle = got;
      this.emitItem(parent, card, true);
    }
    return true;
  }

  /** 지금까지의 요청(처음 몇 개와 마지막)을 보고 제목을 다시 짓는다 */
  async retitle(id: string): Promise<string> {
    const c = this.chats.get(id);
    if (!c) throw new Error('대화를 찾지 못했어요');
    const users = c.items.filter((i) => i.kind === 'user' && i.text?.trim()).map((i) => i.text!.trim());
    if (!users.length) throw new Error('아직 보낸 메시지가 없어 이름을 지을 수 없어요');
    const picked = users.length > 4 ? [...users.slice(0, 3), users[users.length - 1]] : users;
    const text = picked.length === 1 ? picked[0] : picked.map((u, i) => `요청 ${i + 1}: ${u.slice(0, 500)}`).join('\n\n');
    if (!(await this.nameTitle(c, text, true))) throw new Error('이름을 짓지 못했어요. 잠시 뒤에 다시 해 주세요.');
    return c.title;
  }

  private childContext(parent: Chat, task: string): string {
    const users = parent.items.filter((i) => i.kind === 'user').slice(-3).map((i) => `- ${i.text}`);
    const last = [...parent.items].reverse().find((i) => i.kind === 'agent');
    return [
      `[하위 대화 — 부모 대화 ‘${parent.title}’에서 일을 나눠 맡았어요]`,
      '',
      '부모 대화의 최근 요청:',
      users.join('\n') || '(없음)',
      '',
      `부모 대화의 마지막 답변(${last?.agent ? AGENT_NAME[last.agent] : '-'}):`,
      last ? agentText(last).slice(0, 4000) || '(글 없음)' : '(없음)',
      '',
      '이번에 맡은 일:',
      task,
      '',
      '마지막에 무엇을 했는지 짧게 정리해 주세요(부모 대화에 요약이 전달돼요).',
    ].join('\n');
  }

  /** 대화 전용 워크트리와 브랜치를 지운다(커밋하지 않은 변경도 사라진다) */
  private removeWorktree(c: Chat) {
    // 부모의 워크트리를 함께 쓰는 하위 대화를 지울 때 부모의 워크트리·브랜치까지 지우지 않게
    if (!ownsWorktree(c) || !c.repo || !c.branch) return;
    try {
      execFileSync('git', ['-C', c.repo, 'worktree', 'remove', '--force', c.cwd], { stdio: 'ignore', timeout: 60_000 });
    } catch {
      // 이미 지워졌으면 넘어간다
    }
    try {
      execFileSync('git', ['-C', c.repo, 'branch', '-D', c.branch], { stdio: 'ignore', timeout: 30_000 });
    } catch {
      // 브랜치가 없거나 다른 곳에서 쓰는 중
    }
  }

  /** 다른 앱에서 시작한 세션을 대화로 가져온다(앞 기록 포함). 이미 가져왔으면 그 대화 */
  importSession(o: { tool: AgentName; id: string; cwd: string; title: string }): Chat {
    const existing = this.findBySource(o.tool, o.id);
    if (existing) return existing;
    const c: Chat = {
      id: `c${Date.now().toString(36)}${rid()}`,
      title: o.title || path.basename(o.cwd),
      cwd: o.cwd,
      project: path.basename(o.cwd),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      agent: o.tool,
      permission: 'edit',
      source: { tool: o.tool, id: o.id },
      items: [],
    };
    if (o.tool === 'claude') c.claudeSession = o.id;
    else c.codexThread = o.id;
    const history = importHistory(o.tool, o.id, o.cwd);
    c.items.push(...history);
    c.items.push({
      id: rid(),
      kind: 'notice',
      at: Date.now(),
      text: `${o.tool === 'claude' ? 'Claude' : 'Codex'} 앱에서 시작한 대화를 이어받았어요. 여기서 보내는 말은 같은 세션에 이어 붙어요.`,
    });
    this.chats.set(c.id, c);
    this.touch(c);
    this.emit('list');
    return c;
  }

  /** 보관함의 대화를 모두 지운다. withFiles면 워크트리·빈 작업 공간 폴더도. 지운 개수를 돌려준다 */
  purgeArchived(withFiles: boolean): number {
    const ids = [...this.chats.values()].filter((c) => c.archived).map((c) => c.id);
    for (const id of ids) this.remove(id, withFiles);
    return ids.length;
  }

  /** 보관함으로 옮기거나 꺼낸다(대화 기록·워크트리는 그대로) */
  archive(id: string, archived: boolean) {
    const c = this.chats.get(id);
    if (!c) return;
    c.archived = archived;
    this.touch(c);
    this.emit('list');
  }

  rename(id: string, title: string) {
    const c = this.chats.get(id);
    if (!c) return;
    c.title = title.trim() || c.title;
    this.touch(c);
    this.emit('list');
  }

  remove(id: string, withWorktree = false) {
    this.stop(id);
    const c = this.chats.get(id);
    if (c?.sideId && this.chats.has(c.sideId)) this.remove(c.sideId);
    if (c && withWorktree) {
      // 워크트리 대화면 워크트리·브랜치를, 폴더 없이 시작한 대화면 빈 작업 공간 폴더를 함께 지운다
      if (c.scratch && c.cwd.startsWith(SCRATCH_DIR + path.sep)) {
        // 같은 작업 공간을 쓰는 다른 대화(하위 대화 등)가 있으면 폴더는 남긴다
        const shared = [...this.chats.values()].some((o) => o.id !== id && o.cwd === c.cwd);
        if (!shared) fs.rmSync(c.cwd, { recursive: true, force: true });
      }
      else this.removeWorktree(c);
    }
    clearTimeout(this.saveTimers.get(id));
    this.saveTimers.delete(id);
    this.chats.delete(id);
    fs.rmSync(path.join(CHAT_DIR, `${id}.json`), { force: true });
    // 이 대화에 붙인 사진도 지운다(다른 대화가 같은 사진을 쓰면 남긴다: 대기열·하위 대화 등)
    if (c) {
      const mine = new Set(c.items.flatMap((i) => i.images ?? []).concat((c.queue ?? []).flatMap((q) => q.images ?? [])));
      const myFiles = new Set(c.items.flatMap((i) => (i.files ?? []).map((f) => f.id)).concat((c.queue ?? []).flatMap((q) => q.files ?? [])));
      for (const o of this.chats.values())
        for (const i of o.items) {
          for (const x of i.images ?? []) mine.delete(x);
          for (const f of i.files ?? []) myFiles.delete(f.id);
        }
      for (const x of mine) {
        const f = attachmentPath(x);
        if (f) fs.rmSync(f, { force: true });
      }
      for (const x of myFiles) removeFile(x);
    }
    this.emit('list');
  }

  send(chatId: string, o: SendOpts) {
    const c = this.chats.get(chatId);
    if (!c) throw new Error('대화를 찾지 못했어요');
    if (this.isRunning(chatId)) throw new Error('아직 답변 중이에요. 끝나거나 멈춘 뒤에 보내 주세요.');
    const images = o.images?.length ? o.images : undefined;
    if (images && o.agent === 'codex' && (o.viaApp ?? c.viaApp)) throw new Error('Codex 앱으로 보낼 때는 사진을 넣을 수 없어요. "Codex 앱으로"를 끄고 보내 주세요.');
    c.agent = o.agent;
    c.permission = o.permission;
    if (o.model !== undefined) c.models = { ...c.models, [o.agent]: o.model || undefined };
    if (o.chrome !== undefined) c.chrome = o.chrome;
    if (o.viaApp !== undefined) c.viaApp = o.viaApp;
    c.archived = false; // 보관한 대화에 다시 말하면 목록으로 꺼낸다
    // 화면에는 사용자가 쓴 말만, 에이전트에는 맥락을 붙인 지시문(prompt)을 보낸다
    const files = resolveFiles(o.files);
    const folders = o.folders?.length ? o.folders : undefined;
    if (folders) c.linkedFolders = [...new Set([...(c.linkedFolders ?? []), ...folders.map((f) => f.path)])];
    this.push(c, { id: rid(), kind: 'user', at: Date.now(), agent: o.agent, text: o.text, images, files: files.length ? files : undefined, folders });
    const base = o.prompt ?? (o.text || onlyPrompt(images, files, folders));
    this.run(c, o.agent, base + filesNote(files) + foldersNote(folders ?? []), o.permission, images);
  }

  /**
   * 바로 보내기(Enter). 답변 중이 아니면 그냥 보낸다.
   * 답변 중인 Claude에는 지금 턴에 끼워 넣는다(도구를 다 쓰고 다음 단계로 넘어갈 때 읽는다).
   * 끼워 넣을 수 없으면(Codex·에이전트를 바꿨을 때) 지금 답변을 멈추고 이어서 보낸다.
   * Codex 앱으로 보낸 턴은 앱이 처리 중이라 멈출 수 없어 끝난 뒤 보낸다.
   */
  sendNow(chatId: string, o: SendOpts) {
    const c = this.chats.get(chatId);
    if (!c) throw new Error('대화를 찾지 못했어요');
    if (!this.isRunning(chatId)) return this.send(chatId, o);
    const input = this.inputs.get(chatId);
    // 새 폴더는 실행 중인 Claude에 열어 줄 수 없어(--add-dir은 시작할 때만) 끼워 넣지 않고 멈춘 뒤 다시 보낸다
    const newFolder = (o.folders ?? []).some((f) => !c.linkedFolders?.includes(f.path));
    if (input && input.agent === o.agent && !o.prompt && !(newFolder && o.agent === 'claude')) {
      c.permission = o.permission;
      input.inject(o.text, o.images?.length ? o.images : undefined, resolveFiles(o.files), o.folders);
      return;
    }
    if (this.watchers.has(chatId)) {
      this.enqueue(chatId, o);
      return;
    }
    this.enqueue(chatId, o, true);
    this.stop(chatId);
  }

  /** 답변이 끝나면 보내기(⌘Enter). front면 맨 앞에, 멈춘 뒤에도 바로 보낸다 */
  enqueue(chatId: string, o: SendOpts, now = false): QueuedMsg | undefined {
    const c = this.chats.get(chatId);
    if (!c) throw new Error('대화를 찾지 못했어요');
    if (!this.isRunning(chatId) && !c.queue?.length) {
      this.send(chatId, o);
      return undefined;
    }
    if (o.images?.length && o.agent === 'codex' && (o.viaApp ?? c.viaApp)) throw new Error('Codex 앱으로 보낼 때는 사진을 넣을 수 없어요. "Codex 앱으로"를 끄고 보내 주세요.');
    const q: QueuedMsg = { id: rid(), at: Date.now(), text: o.text, agent: o.agent, permission: o.permission, model: o.model, chrome: o.chrome, viaApp: o.viaApp, now: now || undefined, images: o.images?.length ? o.images : undefined, files: o.files?.length ? o.files : undefined, folders: o.folders?.length ? o.folders : undefined };
    c.queue = now ? [q, ...(c.queue ?? [])] : [...(c.queue ?? []), q];
    this.touch(c);
    this.emit('list');
    if (!this.isRunning(chatId)) this.drain(chatId, 'done');
    return q;
  }

  /** 대기열에서 빼기. send면 빼서 바로 보낸다(답변 중이면 끼워 넣기) */
  unqueue(chatId: string, qid: string, send = false) {
    const c = this.chats.get(chatId);
    const q = c?.queue?.find((x) => x.id === qid);
    if (!c || !q) return;
    c.queue = c.queue!.filter((x) => x.id !== qid);
    this.touch(c);
    this.emit('list');
    if (send) this.sendNow(chatId, q);
  }

  /** 답변이 끝났을 때 대기열의 다음 말을 보낸다. 멈췄거나 오류면 기다린다(바로 보낼 말은 예외) */
  private drain(chatId: string, status?: ChatItem['status']) {
    const c = this.chats.get(chatId);
    if (!c?.queue?.length || this.isRunning(chatId)) return;
    if (status !== 'done' && !c.queue[0].now) return;
    const [q, ...rest] = c.queue;
    c.queue = rest;
    this.touch(c);
    this.emit('list');
    try {
      this.send(chatId, q);
    } catch {
      // 보내지 못하면 버린다(대화가 지워진 경우 등)
    }
  }

  /** 사이드 채팅을 지운다(다음 질문은 지금 시점에서 새로 갈라 시작) */
  sideReset(parentId: string) {
    const parent = this.chats.get(parentId);
    if (!parent?.sideId) return;
    this.remove(parent.sideId);
    parent.sideId = undefined;
    this.touch(parent);
  }

  /**
   * 사이드 채팅: 지금 대화를 갈라(fork) 따로 묻는다. 본 대화의 맥락은 알지만, 여기서 나눈 말은 본 대화에 남지 않는다.
   * 읽기 전용으로 답하고, 본 대화가 답변 중이어도 물을 수 있다. fresh면 지금 시점에서 새로 갈라 시작한다.
   */
  side(parentId: string, o: { agent: AgentName; text: string; model?: string; fresh?: boolean }): Chat {
    const parent = this.chats.get(parentId);
    if (!parent) throw new Error('대화를 찾지 못했어요');
    let c = parent.sideId ? this.chats.get(parent.sideId) : undefined;
    if (c && (o.fresh || c.agent !== o.agent)) {
      this.remove(c.id);
      c = undefined;
    }
    // 본 대화가 답변 중이면, 갈라 온 세션에는 그 답변이 아직 다 담기지 않았을 수 있다 — 지금까지 쓴 답변을 붙여 보낸다
    const live = this.isRunning(parentId) ? [...parent.items].reverse().find((i) => i.kind === 'agent' && i.status === 'running') : undefined;
    // 글과 도구 사용을 순서대로 적는다(아직 글 없이 도구만 쓰는 중이어도 무엇을 하는지 알 수 있게)
    const liveText = live ? (live.parts ?? []).map((x) => (x.type === 'text' ? x.text : `· 도구: ${x.label}`)).join('\n').trim() : '';
    const liveNote = liveText
      ? ['', `[참고: 본 대화는 지금 답변 중이에요. 아직 끝나지 않은 답변(글·도구 사용)의 ${liveText.length > 3000 ? '끝부분' : '내용'}이에요]`, liveText.length > 3000 ? `…${liveText.slice(-3000)}` : liveText]
      : [];
    if (c) {
      if (this.isRunning(c.id)) this.sendNow(c.id, { agent: o.agent, text: o.text, permission: 'read', model: o.model });
      else this.send(c.id, { agent: o.agent, text: o.text, permission: 'read', model: o.model, prompt: liveNote.length ? [o.text, ...liveNote].join('\n') : undefined });
      return c;
    }
    const id = `c${Date.now().toString(36)}${rid()}`;
    c = {
      id,
      title: `사이드 · ${parent.title}`,
      cwd: parent.cwd,
      project: parent.project,
      repo: parent.repo,
      branch: parent.branch,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      agent: o.agent,
      permission: 'read',
      parentId,
      side: true,
      scratch: parent.scratch,
      items: [],
    };
    const session = o.agent === 'claude' ? parent.claudeSession : parent.codexThread;
    if (session) c.fork = { agent: o.agent, session };
    parent.sideId = id;
    this.touch(parent);
    this.chats.set(id, c);
    const head = '[사이드 채팅 — 본 대화와 따로 묻는 질문이에요. 파일은 고치지 말고 질문에만 답해 주세요]';
    let prompt = [head, '', o.text, ...liveNote].join('\n');
    if (!session) {
      // 이 에이전트의 세션이 아직 없으면 본 대화의 최근 내용을 붙여 보낸다
      const users = parent.items.filter((i) => i.kind === 'user').slice(-3).map((i) => `- ${i.text}`);
      // 진행 중인 답변은 아래 liveNote로 붙이므로, 여기서는 끝난 답변 중 마지막 것을 쓴다
      const last = [...parent.items].reverse().find((i) => i.kind === 'agent' && i.status !== 'running');
      prompt = [head, '', '본 대화의 최근 요청:', users.join('\n') || '(없음)', '', '본 대화의 마지막 답변:', last ? agentText(last).slice(0, 4000) || '(글 없음)' : '(없음)', ...liveNote, '', '질문:', o.text].join('\n');
    }
    this.send(id, { agent: o.agent, text: o.text, permission: 'read', model: o.model ?? parent.models?.[o.agent], prompt });
    return c;
  }

  /**
   * 이 대화를 Claude·Codex 앱에서 연다(앱에서 이어 가기).
   * - Claude: 공식 CLI `claude --desktop --resume <세션>`. 터미널이 아니면 거절하므로 `script`로 가짜 터미널을 붙여 실행한다.
   * - Codex: 앱 딥링크 `codex://threads/<스레드>`(CLI로 만든 스레드도 열린다).
   * 같은 세션 기록에 두 곳이 동시에 쓰면 메시지가 빠질 수 있어 답변 중에는 막는다.
   * 앱에서 연 뒤 Pulse에서 다시 보내면, 앱이 세션을 열어 두고 있으면 갈라(fork) 이어 간다(run 참고).
   */
  async openInApp(chatId: string, agent: AgentName): Promise<void> {
    const c = this.chats.get(chatId);
    if (!c) throw new Error('대화를 찾지 못했어요');
    if (this.isRunning(chatId)) throw new Error('아직 답변 중이에요. 끝나거나 멈춘 뒤에 앱에서 열어 주세요.');
    const env = agentEnv();
    if (agent === 'codex') {
      if (!c.codexThread) throw new Error('아직 Codex와 나눈 대화가 없어요');
      execFile('open', [`codex://threads/${c.codexThread}`], { env });
      return;
    }
    if (!c.claudeSession) throw new Error('아직 Claude와 나눈 대화가 없어요');
    if (!fs.existsSync(c.cwd)) throw new Error('작업 폴더가 없어서 Claude 앱에서 열 수 없어요');
    const session = c.claudeSession;
    await new Promise<void>((resolve, reject) => {
      // 표준 입력은 /dev/null('ignore')로: 소켓·파이프를 주면 script가 터미널 설정을 읽지 못해 실패한다
      const child = spawn('script', ['-q', '/dev/null', 'claude', '--desktop', '--resume', session], { cwd: c.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout!.on('data', (d) => (out = (out + String(d)).slice(-4000)));
      child.stderr!.on('data', (d) => (out = (out + String(d)).slice(-4000)));
      const timer = setTimeout(() => child.kill('SIGTERM'), 30_000);
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`Claude 앱에서 열지 못했어요: ${e.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        // script가 붙인 터미널 제어 문자를 지우고 마지막 몇 줄만 알린다
        const text = out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/[\r\x04]|\^D/g, '').trim();
        if (code === 0) resolve();
        else reject(new Error(`Claude 앱에서 열지 못했어요: ${summarize(text.split('\n').slice(-3).join(' ') || `종료 코드 ${code}`, 200)}`));
      });
    });
  }

  /** 다른 에이전트에게 넘긴다: 리뷰 요청이면 읽기 전용으로 */
  handoff(chatId: string, o: { to: AgentName; mode: HandoffMode; note?: string; permission: Permission; model?: string; chrome?: boolean; viaApp?: boolean }) {
    const c = this.chats.get(chatId);
    if (!c) throw new Error('대화를 찾지 못했어요');
    if (o.viaApp !== undefined) c.viaApp = o.viaApp;
    if (o.chrome !== undefined) c.chrome = o.chrome;
    if (o.model !== undefined) c.models = { ...c.models, [o.to]: o.model || undefined };
    if (this.isRunning(chatId)) throw new Error('아직 답변 중이에요. 끝나거나 멈춘 뒤에 넘겨 주세요.');
    const from: AgentName = o.to === 'claude' ? 'codex' : 'claude';
    const prompt = this.handoffPrompt(c, from, o.mode, o.note);
    const perm: Permission = o.mode === 'review' ? 'read' : o.permission;
    c.agent = o.to;
    if (o.mode !== 'review') c.permission = o.permission;
    this.push(c, { id: rid(), kind: 'handoff', at: Date.now(), from, to: o.to, mode: o.mode, note: o.note?.trim() || undefined, prompt });
    this.run(c, o.to, prompt, perm);
  }

  private handoffPrompt(c: Chat, from: AgentName, mode: HandoffMode, note?: string): string {
    const users = c.items.filter((i) => i.kind === 'user').slice(-3).map((i) => `- ${i.text}`);
    const lastFrom = [...c.items].reverse().find((i) => i.kind === 'agent' && i.agent === from);
    const fromName = AGENT_NAME[from];
    const status = git(c.cwd, ['status', '--short']).split('\n').slice(0, 40).join('\n');
    const stat = git(c.cwd, ['diff', '--stat', 'HEAD']).split('\n').slice(-25).join('\n');
    const lines = [
      mode === 'review'
        ? `[넘겨받은 작업 — ${fromName}가 한 작업을 리뷰해 주세요]`
        : `[넘겨받은 작업 — ${fromName}가 하던 작업을 이어서 해 주세요]`,
      '',
      '사용자의 요청:',
      users.join('\n') || '(없음)',
      '',
      `${fromName}의 마지막 답변:`,
      lastFrom ? agentText(lastFrom).slice(0, 5000) || '(글 없음)' : '(없음)',
    ];
    if (status) lines.push('', '현재 변경 상태(git status --short):', status);
    if (stat) lines.push('', '변경 통계(git diff --stat HEAD):', stat);
    lines.push('');
    if (mode === 'review') {
      lines.push(
        '지시: `git diff`(새 파일은 `git status`로)로 변경을 직접 확인하고 리뷰해 주세요.',
        '요청을 제대로 이뤘는지, 버그, 빠진 처리, 기존 동작을 깨뜨리는지를 봅니다. 요청 범위 밖의 극단적인 경우나 취향 문제는 "사소함"으로 둡니다.',
        '파일은 고치지 마세요. 결과는 한국어로, "꼭 고칠 것"과 "사소함"으로 나눠 파일:줄과 함께 정리해 주세요.',
      );
    } else {
      lines.push('지시: 위 맥락을 이어받아 남은 작업을 계속해 주세요. 무엇을 했는지 마지막에 짧게 정리해 주세요.');
    }
    if (note?.trim()) lines.push('', `사용자가 덧붙인 말: ${note.trim()}`);
    return lines.join('\n');
  }

  stop(chatId: string) {
    const p = this.procs.get(chatId);
    if (p) {
      this.stopped.add(p);
      p.kill('SIGTERM');
    }
    this.watchers.get(chatId)?.();
  }

  private run(c: Chat, agent: AgentName, prompt: string, perm: Permission, images?: string[]) {
    // Claude 앱·터미널이 이 세션을 열어 두고 있으면 섞이지 않게 대화를 갈라(fork) 새 세션으로 이어 간다
    if (agent === 'claude' && c.claudeSession && !c.fork) {
      const own = new Set([...this.procs.values()].map((p) => p.pid).filter((x): x is number => typeof x === 'number'));
      if (claudeSessionHeldElsewhere(c.claudeSession, own)) {
        c.fork = { agent: 'claude', session: c.claudeSession };
        c.claudeSession = undefined;
        this.push(c, {
          id: rid(),
          kind: 'notice',
          at: Date.now(),
          text: 'Claude 앱(또는 터미널)이 이 대화를 열어 두고 있어서, 맥락이 섞이지 않게 대화를 갈라(fork) 새 대화로 이어 갈게요. Claude 앱의 원래 대화에는 여기서 보낸 말이 보이지 않아요.',
        });
      }
    }
    const item: ChatItem = { id: rid(), kind: 'agent', at: Date.now(), agent, parts: [], status: 'running', model: c.models?.[agent] };
    this.push(c, item);
    if (agent === 'codex' && c.viaApp) {
      void this.runViaCodexApp(c, item, prompt, perm);
      return;
    }
    // 지금 글을 받는 답변 항목. Claude 턴에 말을 끼워 넣으면 새 항목으로 바뀐다
    const cur = { item };
    const fail = (msg: string) => {
      cur.item.status = 'error';
      cur.item.error = msg;
      cur.item.endedAt = Date.now();
      this.emitItem(c, cur.item, true);
    };

    let cmd: string;
    let args: string[];
    if (agent === 'claude') {
      cmd = 'claude';
      // 지시문은 표준 입력(stream-json)으로 보낸다: 답변 중에 들어온 말을 같은 턴에 끼워 넣을 수 있다
      args = ['-p', '--input-format', 'stream-json', '--replay-user-messages', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', ...claudePermArgs(perm, Boolean(c.chrome))];
      if (c.chrome) args.push('--chrome');
      if (c.models?.claude) args.push('--model', c.models.claude);
      // 첨부 파일 폴더는 작업 폴더 밖이라, 읽을 수 있게 열어 둔다(dontAsk 모드에서는 묻지 않고 거부되므로)
      if (fs.existsSync(ATTACH_DIR)) args.push('--add-dir', ATTACH_DIR);
      // 연결한 폴더도 같은 이유로 열어 둔다(지워졌거나 옮겨진 폴더는 뺀다)
      for (const d of c.linkedFolders ?? []) if (fs.existsSync(d)) args.push('--add-dir', d);
      if (c.fork?.agent === 'claude' && !c.claudeSession) args.push('--resume', c.fork.session, '--fork-session');
      else if (c.claudeSession) args.push('--resume', c.claudeSession);
    } else {
      cmd = 'codex';
      // 사진은 --image=<파일>로 붙인다(-i는 값을 여러 개 받아 뒤의 글까지 파일로 읽을 수 있어 '='로 하나씩 주고, 지시문 앞에 --를 둔다)
      const imgs = (images ?? []).map((id) => attachmentPath(id)).filter((f): f is string => Boolean(f)).map((f) => `--image=${f}`);
      const common = ['--json', '--skip-git-repo-check', '-c', `sandbox_mode="${CODEX_SANDBOX[perm]}"`, ...(c.models?.codex ? ['-m', c.models.codex] : []), ...imgs];
      if (c.fork?.agent === 'codex' && !c.codexThread) args = ['exec', 'fork', ...common, '--', c.fork.session, prompt];
      else args = c.codexThread ? ['exec', 'resume', ...common, '--', c.codexThread, prompt] : ['exec', ...common, '-C', c.cwd, '--', prompt];
    }
    // 갈라 시작하는 건 첫 턴 한 번뿐
    if (c.fork?.agent === agent) c.fork = undefined;

    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { cwd: c.cwd, env: agentEnv(), stdio: [agent === 'claude' ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    } catch (e) {
      fail(String(e));
      return;
    }
    this.procs.set(c.id, child);

    // Claude: 보낸 말 수와 Claude가 읽어 간 말 수(--replay-user-messages로 돌려받는다). 다 읽었으면 턴이 끝날 때 입력을 닫는다
    let sent = 0;
    let read = 0;
    const write = (text: string, imgs?: string[]) => {
      sent++;
      // 사진은 글 앞에 이미지 블록으로 붙인다
      const blocks = (imgs ?? []).map(claudeImageBlock).filter(Boolean);
      child.stdin!.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [...blocks, { type: 'text', text }] } })}\n`);
    };
    if (agent === 'claude') {
      child.stdin!.on('error', () => {}); // 이미 끝난 프로세스에 쓰면 나는 오류(EPIPE)는 무시
      write(prompt, images);
      this.inputs.set(c.id, {
        agent,
        inject: (text, imgs, fs0, fd0) => {
          const files = fs0?.length ? fs0 : undefined;
          const folders = fd0?.length ? fd0 : undefined;
          // 지금까지의 답변은 여기서 끊고, 사용자 말 → 이어지는 답변 순서로 보여 준다
          const prev = cur.item;
          if (!prev.parts?.length) {
            // 아직 아무것도 답하지 않았으면 빈 답변을 남기지 않고 그 자리를 사용자 말로 바꾼다
            const user: ChatItem = { id: prev.id, kind: 'user', at: Date.now(), agent, text, steer: true, images: imgs, files, folders };
            for (const k of Object.keys(prev) as (keyof ChatItem)[]) delete prev[k];
            Object.assign(prev, user);
            this.emitItem(c, prev, true);
          } else {
            if (prev.status === 'running') prev.status = 'done';
            this.emitItem(c, prev, true);
            this.push(c, { id: rid(), kind: 'user', at: Date.now(), agent, text, steer: true, images: imgs, files, folders });
          }
          cur.item = { id: rid(), kind: 'agent', at: Date.now(), agent, parts: [], status: 'running', model: prev.model };
          this.push(c, cur.item);
          write((text || onlyPrompt(imgs, files, folders)) + filesNote(files ?? []) + foldersNote(folders ?? []), imgs);
        },
      });
    }
    this.emit('list');

    const parse = agent === 'claude' ? this.claudeParser(c, cur) : this.codexParser(c, item);
    let buf = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          continue; // JSON이 아닌 줄은 무시
        }
        if (agent === 'claude') {
          if (ev.type === 'user' && ev.isReplay) {
            read++;
            continue;
          }
          // 턴이 끝났는데 아직 읽지 않은 말이 있으면 Claude가 이어서 답한다(이 결과는 중간 결과)
          if (ev.type === 'result' && read < sent) continue;
          if (ev.type === 'result') {
            this.inputs.delete(c.id);
            child.stdin!.end();
          }
        }
        parse(ev);
      }
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      stderr = (stderr + d).slice(-8000);
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      this.procs.delete(c.id);
      this.inputs.delete(c.id);
      const how = cmd === 'claude' ? 'npm install -g @anthropic-ai/claude-code' : 'brew install codex';
      fail(err.code === 'ENOENT' ? `'${cmd}' 명령을 찾지 못했어요 → ${how}` : String(err));
      this.emit('list');
    });
    child.on('close', (code, signal) => {
      this.procs.delete(c.id);
      this.inputs.delete(c.id);
      const item = cur.item;
      if (item.status === 'running') {
        if (signal || this.stopped.has(child)) item.status = 'stopped';
        else if (code === 0) item.status = 'done';
        else {
          item.status = 'error';
          let msg = summarize(stderr.trim().split('\n').slice(-3).join(' ') || `종료 코드 ${code}`, 300);
          if (/not logged in|\/login/i.test(msg)) msg += ' → 터미널에서 `claude auth login`으로 로그인해 주세요.';
          item.error ??= msg;
        }
      }
      // Codex 앱이 이 스레드를 열어 두고 있으면(스레드에 쓰는 쪽은 한 곳만 허용) 이어 쓸 수 없다.
      // 이때는 대화를 갈라(fork) 새 스레드로 한 번만 다시 보낸다
      const conflict = /active writer|thread-store conflict/i.test(`${item.error ?? ''} ${stderr}`);
      if (agent === 'codex' && item.status === 'error' && conflict && c.codexThread && !c.fork) {
        const original = c.codexThread;
        Object.assign(item, {
          kind: 'notice',
          parts: undefined,
          status: undefined,
          error: undefined,
          text: 'Codex 앱이 이 대화를 열어 두고 있어서 같은 스레드에 이어 쓸 수 없어요. 대화를 갈라(fork) 새 스레드로 이어 갈게요. Codex 앱의 원래 대화에는 여기서 보낸 말이 보이지 않아요.',
        } satisfies Partial<ChatItem>);
        this.emitItem(c, item, true);
        c.fork = { agent: 'codex', session: original };
        c.codexThread = undefined;
        this.run(c, agent, prompt, perm);
        return;
      }
      item.endedAt = Date.now();
      this.emitItem(c, item, true);
      this.emit('list');
      this.emit('turnEnd', { chatId: c.id, item });
      this.reportToParent(c, item);
    });
  }

  /**
   * Codex 앱으로 보내기: 메시지를 그 스레드의 대기열에 넣고(`codex queue`), 앱에서 그 대화를 뒤에서 열게 해
   * (`open -g codex://threads/<ID>`) Codex 앱이 직접 답하게 한다. 앱이 남기는 세션 기록(rollout)을 따라 읽어 화면에 보여 준다.
   * 앱의 브라우저·Chrome·컴퓨터 유즈를 그대로 쓸 수 있고, 원래 대화에 그대로 이어진다. 모델·권한은 앱 설정을 따른다.
   */
  private async runViaCodexApp(c: Chat, item: ChatItem, prompt: string, perm: Permission) {
    const env = agentEnv();
    // 되돌릴 앱: 창이 있는 일반 앱만(메뉴바 앱은 앞으로 나올 수 없다), Codex 앱 자신은 제외
    const front = await frontApp();
    const prev = front.type === 'Foreground' && front.id && front.id !== CODEX_APP_ID ? front.id : undefined;
    const finish = (status: ChatItem['status'], error?: string) => {
      this.watchers.delete(c.id);
      if (item.status === 'running') item.status = status;
      if (error) item.error = error;
      item.endedAt = Date.now();
      this.emitItem(c, item, true);
      this.emit('list');
      this.emit('turnEnd', { chatId: c.id, item });
      this.reportToParent(c, item);
    };
    let stopped = false;
    this.watchers.set(c.id, () => {
      stopped = true;
    });
    this.emit('list');
    const execCodex = (args: string[], cwd: string) =>
      new Promise<{ code: number; out: string; err: string }>((resolve) => {
        execFile('codex', args, { cwd, env, timeout: 300_000, maxBuffer: 20_000_000 }, (e, out, err) =>
          resolve({ code: e ? ((e as any).code ?? 1) : 0, out: String(out), err: String(err) }),
        ).stdin?.end();
      });

    // 1) 이어 갈 스레드가 없으면 먼저 짧게 하나 만든다(대기열은 이미 있는 스레드에만 넣을 수 있다)
    if (!c.codexThread) {
      item.parts!.push({ type: 'tool', label: 'Codex 앱에서 이어 갈 대화 만드는 중' });
      this.emitItem(c, item);
      const model = c.models?.codex ? ['-m', c.models.codex] : [];
      const r = await execCodex(
        ['exec', '--json', '--skip-git-repo-check', '-c', `sandbox_mode="${CODEX_SANDBOX[perm]}"`, ...model, '-C', c.cwd, '이 대화는 Pulse에서 시작했어요. 다음 메시지를 기다려 주세요. "준비됨"이라고만 답해 주세요.'],
        c.cwd,
      );
      const id = r.out.match(/"thread_id"\s*:\s*"([^"]+)"/)?.[1];
      if (!id) return finish('error', `대화를 만들지 못했어요: ${summarize(r.err || r.out, 200)}`);
      c.codexThread = id;
      this.touch(c);
    }
    if (stopped) return finish('stopped');
    const thread = c.codexThread!;

    // 2) 세션 기록을 지금 끝부분부터 따라 읽을 준비
    const file = codexRollout(thread);
    if (!file) return finish('error', 'Codex 세션 기록을 찾지 못했어요');
    const follower = new JsonlFollower(file, 0);
    follower.read();

    // 3) 대기열에 넣고 4) 앱에서 그 대화를 뒤에서 연다(앞으로 가져오지 않음)
    const q = await execCodex(['queue', '--thread', thread, '--message', prompt], c.cwd);
    if (q.code !== 0) return finish('error', `Codex 앱 대기열에 넣지 못했어요: ${summarize(q.err || q.out, 200)}`);
    item.parts = [{ type: 'tool', label: 'Codex 앱에 보냄 · 앱이 처리하길 기다리는 중' }];
    this.emitItem(c, item);
    // Codex 앱은 링크를 받으면 앞으로 나온다. 보내기 시작할 때 맨 앞이던 일반 앱(prev)을 15초 동안 지켜 되돌린다
    execFile('open', ['-g', `codex://threads/${thread}`], { env });
    if (prev) {
      void (async () => {
        let restored = 0;
        for (let i = 0; i < 60 && restored < 2; i++) {
          await new Promise((r) => setTimeout(r, 250));
          if ((await frontApp()).id === CODEX_APP_ID) {
            execFile('open', ['-b', prev], { env });
            restored++;
          }
        }
      })();
    }

    // 5) 기록을 따라 읽는다
    let started = false;
    const sentAt = Date.now();
    const textAt = new Map<string, number>();
    const timer = setInterval(() => {
      if (stopped) {
        clearInterval(timer);
        return finish('stopped', 'Pulse에서는 따라 읽기만 멈췄어요. Codex 앱에서는 계속 진행될 수 있어요.');
      }
      for (const raw of follower.read()) {
        const e = raw as any;
        const p = e.payload ?? {};
        if (e.type === 'event_msg' && p.type === 'task_started') {
          started = true;
          item.parts = [];
        } else if (e.type === 'event_msg' && p.type === 'thread_settings_applied' && p.thread_settings?.model) {
          item.model = p.thread_settings.model;
        } else if (started && e.type === 'event_msg' && p.type === 'item_completed') {
          const it = p.item ?? {};
          if (it.type === 'AgentMessage') {
            const text = (it.content ?? []).map((x: any) => x.text ?? '').join('');
            if (text) {
              const at = textAt.get(it.id);
              if (at === undefined) {
                item.parts!.push({ type: 'text', text });
                textAt.set(it.id, item.parts!.length - 1);
              } else (item.parts![at] as { type: 'text'; text: string }).text = text;
            }
          } else if (it.type === 'CommandExecution') {
            const cmd = Array.isArray(it.command) ? it.command.join(' ') : String(it.command ?? '');
            item.parts!.push({ type: 'tool', label: `exec  ${summarize(shellCmd(cmd), 160)}` });
          } else if (it.type === 'McpToolCall') {
            item.parts!.push({ type: 'tool', label: `${it.server ?? 'mcp'}  ${it.tool ?? ''}`.trim() });
          }
        } else if (started && e.type === 'response_item' && p.type === 'function_call') {
          // 앱의 브라우저·컴퓨터 유즈 호출은 제목(title)이 붙어 있다
          let title = '';
          try {
            title = JSON.parse(p.arguments ?? '{}').title ?? '';
          } catch {
            // 인자가 JSON이 아니면 이름만
          }
          item.parts!.push({ type: 'tool', label: title ? `${p.name}  ${title}` : describeCodexTool(p.name, p.arguments) });
        } else if (started && e.type === 'event_msg' && p.type === 'task_complete') {
          clearInterval(timer);
          if (!agentText(item) && p.last_agent_message) item.parts!.push({ type: 'text', text: p.last_agent_message });
          return finish('done');
        } else if (started && e.type === 'event_msg' && p.type === 'turn_aborted') {
          clearInterval(timer);
          return finish('stopped', 'Codex 앱에서 멈췄어요');
        }
      }
      if (started) this.emitItem(c, item);
      // 10분이 지나도 앱이 시작하지 않으면 그만 기다린다
      if (!started && Date.now() - sentAt > 600_000) {
        clearInterval(timer);
        finish('error', 'Codex 앱이 10분 동안 메시지를 처리하지 않았어요. Codex 앱에서 이 대화를 열어 확인해 주세요.');
      }
    }, 800);
  }

  /** 하위 대화의 답변이 끝나면 부모 대화에 결과 카드를 남긴다 */
  private reportToParent(c: Chat, item: ChatItem) {
    if (c.side) return;
    const parent = c.parentId ? this.chats.get(c.parentId) : undefined;
    if (!parent) return;
    const text = item.status === 'error' ? item.error : summarize(agentText(item), 220);
    const card = parent.items.find((i) => i.id === c.parentCard);
    if (card) {
      // 같은 카드를 고쳐 쓴다(부모 대화가 하위 대화 알림으로 길어지지 않게)
      Object.assign(card, { agent: item.agent, status: item.status, text, endedAt: Date.now(), childTitle: c.title });
      this.emitItem(parent, card, true);
    } else {
      const fresh: ChatItem = { id: rid(), kind: 'child', at: Date.now(), agent: item.agent, childId: c.id, childTitle: c.title, status: item.status, text };
      c.parentCard = fresh.id;
      this.push(parent, fresh);
    }
  }

  private claudeParser(c: Chat, cur: { item: ChatItem }) {
    const textIndex = new Map<string, number>(); // "메시지ID:블록번호" → parts 위치
    const streamed = new Set<string>(); // 글이 조각으로 들어온 메시지
    const tools = new Set<string>();
    let msgId = '';
    let item = cur.item;
    return (ev: any) => {
      // 말을 끼워 넣어 답변 항목이 바뀌었으면 글 위치 기록을 새로 시작한다
      if (cur.item !== item) {
        item = cur.item;
        textIndex.clear();
      }
      if (ev.session_id && ev.type === 'system' && ev.subtype === 'init') {
        c.claudeSession = ev.session_id;
        recordClaudeSkills(ev.skills); // 입력칸 "/" 목록용
        if (typeof ev.model === 'string') item.model = ev.model;
      }
      if (ev.parent_tool_use_id) return; // 하위 에이전트 내부 대화는 넣지 않는다
      if (ev.type === 'stream_event') {
        const e = ev.event;
        if (e?.type === 'message_start') msgId = e.message?.id ?? '';
        else if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
          const key = `${msgId}:${e.index}`;
          let at = textIndex.get(key);
          if (at === undefined) {
            item.parts!.push({ type: 'text', text: '' });
            at = item.parts!.length - 1;
            textIndex.set(key, at);
          }
          (item.parts![at] as { type: 'text'; text: string }).text += e.delta.text;
          streamed.add(msgId);
          this.emitItem(c, item);
        }
      } else if (ev.type === 'assistant') {
        const m = ev.message;
        for (const b of m?.content ?? []) {
          if (b.type === 'tool_use' && !tools.has(b.id)) {
            tools.add(b.id);
            item.parts!.push({ type: 'tool', label: describeClaudeTool(b.name, b.input) });
          } else if (b.type === 'text' && !streamed.has(m.id) && b.text) {
            item.parts!.push({ type: 'text', text: b.text });
          }
        }
        this.emitItem(c, item);
      } else if (ev.type === 'result') {
        if (ev.session_id) c.claudeSession = ev.session_id;
        item.costUsd = ev.total_cost_usd;
        if (ev.is_error || ev.subtype !== 'success') {
          item.status = 'error';
          item.error = summarize(String(ev.result ?? ev.subtype ?? '오류'), 400);
          if (/not logged in|\/login/i.test(item.error)) item.error += ' → 터미널에서 `claude auth login`으로 로그인해 주세요.';
        } else {
          item.status = 'done';
          if (!agentText(item) && typeof ev.result === 'string') item.parts!.push({ type: 'text', text: ev.result });
        }
        this.emitItem(c, item, true);
      }
    };
  }

  private codexParser(c: Chat, item: ChatItem) {
    const textIndex = new Map<string, number>();
    return (ev: any) => {
      if (ev.type === 'thread.started' && ev.thread_id) c.codexThread = ev.thread_id;
      else if (ev.type === 'item.started' && ev.item?.type === 'command_execution') {
        item.parts!.push({ type: 'tool', label: `exec  ${summarize(shellCmd(String(ev.item.command ?? '')), 160)}` });
        this.emitItem(c, item);
      } else if ((ev.type === 'item.completed' || ev.type === 'item.updated') && ev.item) {
        const it = ev.item;
        if (it.type === 'agent_message' && typeof it.text === 'string') {
          const at = textIndex.get(it.id);
          if (at === undefined) {
            item.parts!.push({ type: 'text', text: it.text });
            textIndex.set(it.id, item.parts!.length - 1);
          } else (item.parts![at] as { type: 'text'; text: string }).text = it.text;
          this.emitItem(c, item);
        } else if (it.type === 'file_change' && ev.type === 'item.completed') {
          for (const ch of it.changes ?? []) item.parts!.push({ type: 'tool', label: `${ch.kind ?? 'edit'}  ${path.basename(String(ch.path ?? ''))}` });
          this.emitItem(c, item);
        }
      } else if (ev.type === 'turn.failed' || ev.type === 'error') {
        item.status = 'error';
        item.error = summarize(String(ev.error?.message ?? ev.message ?? '오류'), 400);
        this.emitItem(c, item, true);
      } else if (ev.type === 'turn.completed') {
        if (item.status === 'running') item.status = 'done';
        this.emitItem(c, item, true);
      }
    };
  }
}
