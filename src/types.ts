export type Tool = 'claude' | 'codex';

/** 어댑터가 파일에서 읽어낸 원시 상태. done/idle 구분은 store가 한다. */
export type RawState = 'running' | 'waiting' | 'completed' | 'aborted' | 'stale' | 'idle';

/** 화면에 보이는 최종 상태 */
export type State = 'running' | 'waiting' | 'done' | 'stale' | 'aborted' | 'idle';

export interface RawSession {
  tool: Tool;
  id: string;
  title: string;
  cwd: string;
  branch?: string;
  surface: 'desktop' | 'cli';
  state: RawState;
  /** running이면 시작 시각, completed/aborted면 끝난 시각 */
  stateSince: number;
  lastActivityAt: number;
  lastAction?: string;
  lastMessage?: string;
  tokens?: number;
  /** Codex: 지금 돌고 있는 서브에이전트 수 */
  subagents?: number;
  /** Claude Code: 세션 프로세스 pid (CLI면 터미널 tty를 찾는 데 쓴다) */
  pid?: number;
  /** 내린 명령(마지막 입력이 짧은 대답이면 그 전의 원래 명령), 두 줄 정도 */
  prompt?: string;
  /** 원래 명령 뒤에 붙인 짧은 대답("응, 진행해" 등) */
  promptReply?: string;
  /** 전체 명령(툴팁용) */
  promptFull?: string;
  /** 마지막 답변 한 줄 요약 */
  summary?: string;
  /** AI 요약 입력용 원문(화면·JSON에는 내보내지 않는다) */
  promptRaw?: string;
  messageRaw?: string;
  /** 앱에서 그 세션을 바로 여는 딥링크 (claude://code/continue?session=local_… / codex://threads/…) */
  link?: string;
  /** Claude 데스크톱 세션 ID(local_…) */
  hostId?: string;
}

export interface AgentSession extends Omit<RawSession, 'state'> {
  key: string;
  state: State;
  project: string;
  /** Claude 데스크톱에서 다른 세션이 띄운 하위 세션이면: 부모 세션 key(목록에 있을 때)와 제목 */
  parentKey?: string;
  parentTitle?: string;
  worktree?: string;
}
