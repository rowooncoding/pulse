import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeAdapter } from './adapters/claude.js';
import { ClaudeDesktopIndex } from './adapters/claudeDesktop.js';
import { CodexAdapter } from './adapters/codex.js';
import type { AgentSession, RawSession, State } from './types.js';
import { branchOf } from './util/git.js';
import { Summarizer } from './summarizer.js';

const STATE_DIR = path.join(os.homedir(), '.ai-status');
const SEEN_FILE = path.join(STATE_DIR, 'seen.json');

/** 이 시간보다 오래된 완료는 "확인 전"으로 강조하지 않는다 */
const DONE_TTL = 12 * 60 * 60_000;

export const RANGES = [
  { label: '24시간', ms: 24 * 60 * 60_000 },
  { label: '7일', ms: 7 * 24 * 60 * 60_000 },
] as const;

interface Seen {
  /** 처음 실행한 시각 - 15분. 그 이전 완료는 이미 본 것으로 친다 */
  baseline: number;
  ack: Record<string, number>;
}

function loadSeen(): Seen {
  try {
    const s = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8'));
    if (typeof s.baseline === 'number') return { baseline: s.baseline, ack: s.ack ?? {} };
  } catch {
    // 첫 실행
  }
  const seen = { baseline: Date.now() - 15 * 60_000, ack: {} };
  saveSeen(seen);
  return seen;
}

function seenMtime(): number {
  try {
    return fs.statSync(SEEN_FILE).mtimeMs;
  } catch {
    return 0;
  }
}

function saveSeen(seen: Seen) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(SEEN_FILE, JSON.stringify(seen));
  } catch {
    // 저장 실패해도 화면은 계속
  }
}

/** cwd → 프로젝트 이름과 워크트리 이름 */
export function locate(cwd: string): { project: string; worktree?: string } {
  const home = os.homedir();
  const cc = cwd.match(/^(.*)\/\.claude\/worktrees\/([^/]+)/);
  if (cc) return { project: path.basename(cc[1]), worktree: cc[2] };
  const cx = cwd.match(/\/\.codex\/worktrees\/([^/]+)\/([^/]+)/);
  if (cx) return { project: cx[2], worktree: cx[1] };
  // ai-status flow가 만든 워크트리: ~/.ai-status/worktrees/<프로젝트>/<흐름 ID>
  const fl = cwd.match(/\/\.ai-status\/worktrees\/([^/]+)\/([^/]+)/);
  if (fl) return { project: fl[1], worktree: fl[2] };
  if (cwd === home) return { project: '~' };
  return { project: path.basename(cwd) };
}

export const STATE_ORDER: State[] = ['running', 'waiting', 'done', 'stale', 'aborted', 'idle'];

/** 화면·메뉴바에 보이는 상태: 진행 중(실행·입력 대기·응답 없음)과 완료(확인 전)만 */
export const VISIBLE_STATES: State[] = ['running', 'waiting', 'stale', 'done'];
export const isVisible = (s: { state: State }) => VISIBLE_STATES.includes(s.state);

export class Store {
  private claude = new ClaudeAdapter();
  private desktop = new ClaudeDesktopIndex();
  private codex: CodexAdapter;
  private seen = loadSeen();
  readonly summarizer: Summarizer;
  private seenMtime = seenMtime();
  rangeIndex = 0;

  /** ai=true면 아직 없는 요약을 Claude API로 만든다(메뉴바 앱의 watch 프로세스만). false면 저장된 요약만 쓴다 */
  constructor(opts: { ai?: boolean } = {}) {
    this.codex = new CodexAdapter(RANGES[0].ms);
    this.summarizer = new Summarizer(!!opts.ai);
  }

  /** AI 요약 상태: on / off(키 없음) / 마지막 오류 */
  get aiStatus(): string {
    if (this.summarizer.isDisabled) return 'disabled';
    if (!this.summarizer.available) return 'off';
    return this.summarizer.lastError ?? 'on';
  }

  cycleRange() {
    this.rangeIndex = (this.rangeIndex + 1) % RANGES.length;
    this.codex.windowMs = RANGES[this.rangeIndex].ms;
  }

  /** 다른 프로세스(대시보드·메뉴바)가 확인한 기록을 반영한다 */
  private syncSeen() {
    const m = seenMtime();
    if (m !== this.seenMtime) {
      this.seen = loadSeen();
      this.seenMtime = m;
    }
  }

  ack(...keys: string[]) {
    this.seenMtime = -1;
    this.syncSeen();
    const now = Date.now();
    for (const k of keys) this.seen.ack[k] = now;
    saveSeen(this.seen);
    this.seenMtime = seenMtime();
  }

  private resolve(raw: RawSession, now: number): AgentSession {
    const key = `${raw.tool}:${raw.id}`;
    let state: State;
    if (raw.state === 'completed') {
      const seenAt = Math.max(this.seen.baseline, this.seen.ack[key] ?? 0);
      state = raw.stateSince > seenAt && now - raw.stateSince < DONE_TTL ? 'done' : 'idle';
    } else {
      state = raw.state;
    }
    const loc = locate(raw.cwd);
    const { promptRaw, messageRaw, ...rest } = raw;
    let { prompt, summary } = raw;
    // 화면에 보이는 세션만 AI로 요약한다(요약이 아직 없으면 규칙 기반 값을 그대로 쓴다)
    if (isVisible({ state })) {
      prompt = this.summarizer.get('prompt', promptRaw) ?? prompt;
      if (state === 'done') {
        const ctx = promptRaw ? `[사용자 지시]\n${promptRaw.slice(0, 1500)}\n\n[에이전트 최종 답변]` : undefined;
        summary = this.summarizer.get('result', messageRaw, ctx) ?? summary;
      }
    }
    return { ...rest, prompt, summary, key, state, ...loc, branch: raw.branch ?? branchOf(raw.cwd) };
  }

  collect(): AgentSession[] {
    this.syncSeen();
    const now = Date.now();
    const range = RANGES[this.rangeIndex].ms;
    const raws = [...this.claude.collect(), ...this.codex.collect()];
    const list = raws
      .map((r) => this.resolve(r, now))
      .filter((s) => s.state !== 'idle' || now - s.lastActivityAt < range || s.tool === 'claude')
      .sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || b.lastActivityAt - a.lastActivityAt);
    // Claude 데스크톱의 부모·자식 관계(하위 세션)를 붙인다
    const byHost = new Map(list.filter((s) => s.hostId).map((s) => [s.hostId!, s]));
    for (const s of list) {
      const parent = this.desktop.get(s.hostId)?.parent;
      if (!parent) continue;
      s.parentKey = byHost.get(parent)?.key;
      s.parentTitle = this.desktop.get(parent)?.title ?? byHost.get(parent)?.title;
    }
    return list;
  }
}

/** 두 도구가 같은 폴더에서 동시에 실행 중인 곳 */
export function conflicts(sessions: AgentSession[]): string[] {
  const busy = (s: AgentSession) => s.state === 'running' || s.state === 'waiting';
  const byCwd = new Map<string, Set<string>>();
  for (const s of sessions) {
    if (!busy(s)) continue;
    let set = byCwd.get(s.cwd);
    if (!set) byCwd.set(s.cwd, (set = new Set()));
    set.add(s.tool);
  }
  return [...byCwd.entries()]
    .filter(([, tools]) => tools.size > 1)
    .map(([cwd]) => {
      const l = locate(cwd);
      return l.worktree ?? l.project;
    });
}
