// 서버(ai-status serve)와 주고받기. 토큰은 앱이 주소(?t=)로 넘겨 준다.
export type AgentName = 'claude' | 'codex';
export type Permission = 'read' | 'edit' | 'full';
export type HandoffMode = 'review' | 'continue';

export type Part = { type: 'text'; text: string } | { type: 'tool'; label: string };

export interface ChatItem {
  id: string;
  kind: 'user' | 'agent' | 'handoff' | 'notice' | 'child';
  /** child: 하위 대화 카드 */
  childId?: string;
  childTitle?: string;
  at: number;
  agent?: AgentName;
  text?: string;
  parts?: Part[];
  status?: 'running' | 'done' | 'error' | 'stopped';
  error?: string;
  endedAt?: number;
  costUsd?: number;
  model?: string;
  from?: AgentName;
  to?: AgentName;
  mode?: HandoffMode;
  note?: string;
  prompt?: string;
  imported?: boolean;
  /** 답변 도중에 바로 보낸 말 */
  steer?: boolean;
  /** 함께 보낸 사진(attachments 아이디) */
  images?: string[];
  /** 함께 보낸 파일 */
  files?: AttFile[];
  /** 연결한 폴더(복사하지 않은 원래 폴더) */
  folders?: LinkedFolder[];
}

export interface LinkedFolder {
  path: string;
  name: string;
}

export interface AttFile {
  id: string;
  name: string;
  size: number;
  path: string;
}

/** 답변이 끝나면 보낼 말 */
export interface QueuedMsg {
  id: string;
  at: number;
  text: string;
  agent: AgentName;
  permission: Permission;
  now?: boolean;
  images?: string[];
  files?: string[];
  folders?: LinkedFolder[];
}

export interface Chat {
  id: string;
  title: string;
  cwd: string;
  project: string;
  createdAt: number;
  updatedAt: number;
  agent: AgentName;
  permission: Permission;
  claudeSession?: string;
  codexThread?: string;
  source?: { tool: AgentName; id: string };
  repo?: string;
  branch?: string;
  parentId?: string;
  models?: Partial<Record<AgentName, string>>;
  chrome?: boolean;
  viaApp?: boolean;
  scratch?: boolean;
  /** 이 대화의 사이드 채팅 ID */
  sideId?: string;
  items: ChatItem[];
  running?: boolean;
}

export interface ChatMeta {
  id: string;
  title: string;
  cwd: string;
  project: string;
  updatedAt: number;
  agent: AgentName;
  lastAgent?: AgentName;
  agents: AgentName[];
  running: boolean;
  lastStatus?: ChatItem['status'];
  preview?: string;
  source?: { tool: AgentName; id: string };
  branch?: string;
  parentId?: string;
  archived?: boolean;
  scratch?: boolean;
  /** 이 대화 전용 워크트리가 있는지(지울 때 함께 지울 수 있음) */
  worktree?: boolean;
  /** 답변이 끝나면 보낼 말 */
  queue?: QueuedMsg[];
}

export interface Session {
  tool: AgentName;
  key: string;
  id: string;
  title: string;
  cwd: string;
  project: string;
  branch?: string;
  worktree?: string;
  surface: string;
  state: string;
  stateSince: number;
  lastActivityAt: number;
  lastAction?: string;
  lastMessage?: string;
  prompt?: string;
  promptReply?: string;
  summary?: string;
  /** Claude 데스크톱 하위 세션이면 부모 세션 key(목록에 있을 때)와 제목 */
  parentKey?: string;
  parentTitle?: string;
}

export interface Flow {
  id: string;
  task: string;
  project: string;
  repo: string;
  worktree: string;
  branch: string;
  status: 'running' | 'awaiting_approval' | 'failed' | 'stopped';
  step: string;
  round: number;
  maxRounds: number;
  activity?: string;
  verdict?: 'pass' | 'changes';
  reviewSummary?: string;
  mustFix: number;
  minor: number;
  error?: string;
  diffStat?: string;
  startedAt: number;
  updatedAt: number;
}

export interface Repo {
  path: string;
  name: string;
  /** git 저장소인지(아니면 워크트리·자동 교차 리뷰를 쓸 수 없다) */
  git?: boolean;
}

export interface State {
  at: number;
  sessions: Session[];
  conflicts: string[];
  flows: Flow[];
  repos: Repo[];
  /** 세션 key → 이어받은 대화 ID */
  linked: Record<string, string>;
}

const params = new URLSearchParams(location.search);
const token = params.get('t') ?? sessionStorage.getItem('ai-status-token') ?? '';
if (params.get('t')) sessionStorage.setItem('ai-status-token', token);

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', 'x-ai-status-token': token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `요청 실패 (${res.status})`);
  return data as T;
}

/** 사진 올리기: 파일을 그대로 보내고 아이디를 받는다 */
export async function uploadImage(file: Blob): Promise<string> {
  const res = await fetch('/api/attachments', { method: 'POST', headers: { 'content-type': file.type, 'x-ai-status-token': token }, body: file });
  const data = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
  if (!res.ok || !data.id) throw new Error(data.error ?? `사진을 올리지 못했어요 (${res.status})`);
  return data.id;
}

/** 파일 올리기: 파일을 그대로 보내고(이름은 주소로) 정보를 받는다 */
export async function uploadFile(file: File): Promise<AttFile> {
  const res = await fetch(`/api/files?name=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-ai-status-token': token },
    body: file,
  });
  const data = (await res.json().catch(() => ({}))) as Partial<AttFile> & { error?: string };
  if (!res.ok || !data.id) throw new Error(data.error ?? `파일을 올리지 못했어요 (${res.status})`);
  return data as AttFile;
}

// ── 메뉴바 앱(Pulse) 통로: 진짜 경로가 필요한 일(폴더 고르기·끌어다 놓은 폴더)은 앱이 한다. 브라우저에서는 없다 ──

type NativeMsg = { cmd: 'pick'; folders?: boolean; files?: boolean; multiple?: boolean; prompt?: string; message?: string } | { cmd: 'dropped' };
const nativeHandler = (window as unknown as { webkit?: { messageHandlers?: { pulse?: { postMessage: (m: NativeMsg) => Promise<unknown> } } } }).webkit?.messageHandlers?.pulse;

/** Pulse 앱 창 안에서 열렸는지(브라우저면 false) */
export const inApp = Boolean(nativeHandler);

export const native = {
  /** macOS 고르기 창을 띄워 고른 경로를 받는다(취소하면 빈 목록) */
  pick: async (o: { folders?: boolean; files?: boolean; multiple?: boolean; prompt?: string; message?: string }): Promise<string[]> =>
    nativeHandler ? ((await nativeHandler.postMessage({ cmd: 'pick', ...o })) as string[]) ?? [] : [],
  /** 방금 끌어다 놓은 항목의 진짜 경로(Finder에서 놓은 게 아니면 빈 목록) */
  dropped: async (): Promise<string[]> => (nativeHandler ? ((await nativeHandler.postMessage({ cmd: 'dropped' })) as string[]) ?? [] : []),
};

/** 경로로 넣은 항목: 폴더는 연결, 사진·파일은 서버가 복사해 둔다 */
export type Imported = { kind: 'image'; id: string; name: string; size: number } | ({ kind: 'file' } & AttFile) | ({ kind: 'folder' } & LinkedFolder);

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

/** <img>에 쓸 사진 주소(이미지 태그는 헤더를 못 붙여서 토큰을 주소에 붙인다) */
export const imageUrl = (id: string) => `/api/attachments/${encodeURIComponent(id)}?t=${encodeURIComponent(token)}`;

export interface ModelOption {
  value: string;
  label: string;
  hint?: string;
}
export type ModelOptions = Record<AgentName, ModelOption[]>;

export interface UsageWindow {
  label: string;
  percent: number;
  resetsAt?: number;
  resetsText?: string;
}
export interface Usage {
  claude: {
    ok: boolean;
    windows: UsageWindow[];
    summary?: string;
    contributors: { percent: number; text: string }[];
    sections?: { summary: string; items: { percent: number; text: string }[] }[];
    plan?: string;
    checkedAt: number;
    error?: string;
  };
  codex: { ok: boolean; windows: UsageWindow[]; plan?: string; credits?: number; recordedAt?: number; checkedAt: number; error?: string };
  pulse: {
    today: Record<AgentName, { turns: number; cost: number }>;
    week: Record<AgentName, { turns: number; cost: number }>;
    days: { at: number; claude: number; codex: number }[];
  };
}

export interface SkillInfo {
  name: string;
  description?: string;
  source: 'user' | 'project' | 'plugin' | 'system';
}

export interface GitCommit {
  sha: string;
  subject: string;
  at: number;
}

/** 오른쪽 작업 패널: 대화가 작업하는 폴더의 git 상태 */
export interface GitStatus {
  repo: boolean;
  cwd: string;
  branch?: string;
  head?: GitCommit;
  base?: { sha: string; from?: string; kind: 'start' | 'head' };
  upstream?: { name: string; ahead: number; behind: number };
  commits: GitCommit[];
  dirty: string[];
  diff: string;
  truncated: boolean;
}

export const api = {
  skills: (agent: AgentName, cwd: string) => call<SkillInfo[]>('GET', `/api/skills?agent=${agent}&cwd=${encodeURIComponent(cwd)}`),
  chat: (id: string) => call<Chat>('GET', `/api/chats/${id}`),
  gitStatus: (id: string) => call<GitStatus>('GET', `/api/chats/${id}/git`),
  models: () => call<ModelOptions>('GET', '/api/models'),
  usage: (refresh = false) => call<Usage>('GET', `/api/usage${refresh ? '?refresh=1' : ''}`),
  archive: (id: string, archived: boolean) => call('POST', `/api/chats/${id}/archive`, { archived }),
  purgeArchived: (withFiles: boolean) => call<{ removed: number }>('POST', '/api/archive/purge', { withFiles }),
  create: (b: { cwd: string; agent: AgentName; permission: Permission; text: string; images?: string[]; files?: string[]; folders?: string[]; worktree?: boolean; model?: string; chrome?: boolean; viaApp?: boolean }) => call<{ id: string }>('POST', '/api/chats', b),
  /** mode: now = 답변 중이면 지금 답변에 끼워 넣기, queue = 답변이 끝나면 보내기 */
  send: (id: string, b: { agent: AgentName; permission: Permission; text: string; images?: string[]; files?: string[]; folders?: string[]; model?: string; chrome?: boolean; viaApp?: boolean; mode?: 'now' | 'queue' }) =>
    call('POST', `/api/chats/${id}/send`, b),
  unqueue: (id: string, qid: string, send = false) => call('POST', `/api/chats/${id}/unqueue`, { qid, send }),
  side: (id: string, b: { agent: AgentName; text: string; model?: string; fresh?: boolean }) => call<{ id: string }>('POST', `/api/chats/${id}/side`, b),
  sideReset: (id: string) => call('POST', `/api/chats/${id}/sidereset`, {}),
  /** 이 대화를 Claude·Codex 앱에서 연다(앱에서 이어 가기) */
  openInApp: (id: string, agent: AgentName) => call('POST', `/api/chats/${id}/openapp`, { agent }),
  handoff: (id: string, b: { to: AgentName; mode: HandoffMode; note?: string; permission: Permission; model?: string; chrome?: boolean; viaApp?: boolean }) =>
    call('POST', `/api/chats/${id}/handoff`, b),
  stop: (id: string) => call('POST', `/api/chats/${id}/stop`, {}),
  spawn: (id: string, b: { agent: AgentName; permission: Permission; text: string; worktree: boolean; model?: string; chrome?: boolean }) => call<{ id: string }>('POST', `/api/chats/${id}/spawn`, b),
  rename: (id: string, title: string) => call('POST', `/api/chats/${id}/rename`, { title }),
  retitle: (id: string) => call<{ title: string }>('POST', `/api/chats/${id}/retitle`, {}),
  remove: (id: string, withWorktree = false) => call('DELETE', `/api/chats/${id}${withWorktree ? '?worktree=1' : ''}`),
  openSession: (tool: AgentName, id: string) => call<{ id: string; running: boolean }>('POST', '/api/sessions/open', { tool, id }),
  ackSession: (key: string) => call('POST', '/api/sessions/ack', { key }),
  focusSession: (key: string) => call('POST', '/api/sessions/focus', { key }),
  reveal: (p: string) => call('POST', '/api/reveal', { path: p }),
  importPaths: (paths: string[]) => call<{ items: Imported[] }>('POST', '/api/import-paths', { paths }).then((r) => r.items),
  addWorkspace: (path: string) => call<{ path: string; name: string; git: boolean }>('POST', '/api/workspaces', { path }),
  startFlow: (repo: string, task: string) => call('POST', '/api/flows', { repo, task }),
  hideFlow: (id: string) => call('POST', `/api/flows/${id}/hide`, {}),
  discardFlow: (id: string) => call('POST', `/api/flows/${id}/discard`, {}),
  flowDiff: (id: string) => call('POST', `/api/flows/${id}/diff`, {}),
};

export function connectEvents(handlers: {
  state: (s: State) => void;
  chats: (c: ChatMeta[]) => void;
  item: (e: { chatId: string; item: ChatItem }) => void;
  connected: (ok: boolean) => void;
}): () => void {
  const es = new EventSource(`/api/events?t=${encodeURIComponent(token)}`);
  es.addEventListener('state', (e) => handlers.state(JSON.parse((e as MessageEvent).data)));
  es.addEventListener('chats', (e) => handlers.chats(JSON.parse((e as MessageEvent).data)));
  es.addEventListener('item', (e) => handlers.item(JSON.parse((e as MessageEvent).data)));
  es.onopen = () => handlers.connected(true);
  es.onerror = () => handlers.connected(false);
  return () => es.close();
}

/** 새 채팅에서 "폴더 없이"를 고른 값(서버가 빈 작업 공간을 만든다) */
export const SCRATCH = '__scratch__';

export const AGENT_LABEL: Record<AgentName, string> = { claude: 'Claude Code', codex: 'Codex' };
export const PERM_LABEL: Record<Permission, string> = { read: '읽기 전용', edit: '수정 허용', full: '전체 허용' };
export const PERM_HELP: Record<Permission, string> = {
  read: '파일을 읽고 git 상태만 볼 수 있어요. 수정·명령 실행은 막혀요.',
  edit: '파일 수정과 검사 명령(테스트·타입 검사·빌드)까지 확인 없이 해요. push·commit·reset 같은 git 조작은 막혀요.',
  full: '확인 없이 모든 명령을 실행해요(push 포함). 믿을 수 있는 작업에만 쓰세요.',
};

/** 흐름 지우기: 확인 창을 띄우고 지운다. 지웠으면 true */
export async function confirmDiscardFlow(f: Flow, notify: (m: string) => void): Promise<boolean> {
  const running = f.status === 'running';
  const msg = [
    running ? `진행 중인 흐름 ‘${f.task}’을 멈추고 지울까요?` : `흐름 ‘${f.task}’을 지울까요?`,
    `워크트리 폴더, 브랜치 ${f.branch}, 흐름 기록이 함께 지워져요.`,
    '커밋하지 않은 변경은 사라지고 되돌릴 수 없어요. 원래 저장소의 다른 브랜치는 건드리지 않아요.',
  ].join('\n');
  if (!confirm(msg)) return false;
  try {
    await api.discardFlow(f.id);
    notify('흐름을 지웠어요');
    return true;
  } catch (e) {
    notify((e as Error).message);
    return false;
  }
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return '방금';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}분 전`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}시간 전`;
  return `${Math.round(h / 24)}일 전`;
}
