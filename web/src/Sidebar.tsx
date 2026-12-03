import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { ago, api, confirmDiscardFlow, type AgentName, type ChatMeta, type Session, type State, type Usage } from './api';
import type { View } from './App';
import { AgentIcon, AgentNames, AgentStack } from './AgentIcon';
import { ThemePicker } from './themes/ThemePicker';
import type { ThemeId } from './themes';

const STATE_LABEL: Record<string, string> = { running: '실행 중', waiting: '입력 대기', stale: '응답 없음', done: '완료' };
const FLOW_LABEL: Record<string, string> = { running: '진행 중', awaiting_approval: '승인 대기', failed: '실패', stopped: '중단' };

type Filter = 'all' | AgentName;

/** 부모 바로 아래에 자식이 오도록 줄을 세운다(부모가 목록에 없으면 그냥 제자리에) */
function nest<T>(items: T[], id: (t: T) => string, parent: (t: T) => string | undefined): { item: T; depth: number }[] {
  const ids = new Set(items.map(id));
  const kids = new Map<string, T[]>();
  for (const t of items) {
    const p = parent(t);
    if (p && ids.has(p) && p !== id(t)) kids.set(p, [...(kids.get(p) ?? []), t]);
  }
  const out: { item: T; depth: number }[] = [];
  const visit = (t: T, depth: number) => {
    out.push({ item: t, depth });
    for (const k of kids.get(id(t)) ?? []) visit(k, depth + 1);
  };
  for (const t of items) {
    const p = parent(t);
    if (!(p && ids.has(p) && p !== id(t))) visit(t, 0);
  }
  return out;
}

export function Sidebar(p: {
  state: State;
  chats: ChatMeta[];
  view: View;
  /** 분할창 오른쪽에 열린 대화 */
  split?: string | null;
  onNew: () => void;
  onChat: (id: string) => void;
  /** 옆(오른쪽 창)에 열기 */
  onChatSide?: (id: string) => void;
  onFlow: (id: string) => void;
  onSession: (s: Session) => void;
  onChatRemoved: (id: string) => void;
  usage?: Usage;
  onUsage: () => void;
  onFlowRemoved: (id: string) => void;
  theme: ThemeId;
  onTheme: (t: ThemeId) => void;
  onCollapse: () => void;
  /** 접혀 있는지, 접힌 채 마우스로 잠깐 펼쳐 보는 중인지 */
  collapsed?: boolean;
  peek?: boolean;
  onHover?: (inside: boolean) => void;
  notify: (m: string) => void;
}) {
  const { state, view } = p;
  const [filter, setFilter] = useState<Filter>(() => (localStorage.getItem('side-filter') as Filter) || 'all');
  useEffect(() => localStorage.setItem('side-filter', filter), [filter]);

  const show = (agents: AgentName[]) => filter === 'all' || agents.includes(filter);
  const chats = p.chats.filter((c) => show(c.agents.length ? c.agents : [c.agent]));
  const active = chats.filter((c) => !c.archived);
  const archived = chats.filter((c) => c.archived);

  // 전체 탭: 대화를 에이전트별로 묶는다(하위 대화는 맨 위 부모의 묶음을 따른다)
  type Group = 'claude' | 'codex' | 'both';
  const byId = new Map(active.map((c) => [c.id, c]));
  const agentsOf = (c: ChatMeta) => (c.agents.length ? c.agents : [c.agent]);
  const groupOf = (c: ChatMeta): Group => {
    let root = c;
    const seen = new Set<string>();
    while (root.parentId && byId.has(root.parentId) && !seen.has(root.id)) {
      seen.add(root.id);
      root = byId.get(root.parentId)!;
    }
    const a = agentsOf(root);
    return a.includes('claude') && a.includes('codex') ? 'both' : a[0] === 'codex' ? 'codex' : 'claude';
  };
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem('side-collapsed') ?? '{}');
    } catch {
      return {};
    }
  });
  useEffect(() => localStorage.setItem('side-collapsed', JSON.stringify(collapsed)), [collapsed]);
  const GROUPS: { key: Group; label: string; icon: ReactNode }[] = [
    { key: 'claude', label: 'Claude Code', icon: <AgentIcon agent="claude" size="sm" /> },
    { key: 'codex', label: 'Codex', icon: <AgentIcon agent="codex" size="sm" /> },
    {
      key: 'both',
      label: 'Claude + Codex · 넘기기',
      icon: (
        <span className="agent-stack two mini">
          <AgentIcon agent="claude" size="sm" />
          <AgentIcon agent="codex" size="sm" />
        </span>
      ),
    },
  ];
  const [showArchive, setShowArchive] = useState(false);

  const remove = async (c: ChatMeta) => {
    if (!confirm(`‘${c.title}’ 대화를 지울까요?\nClaude·Codex 쪽 세션 기록은 그대로 남아요.`)) return;
    // 워크트리 대화면 작업 공간도 지울지 한 번 더 묻는다(커밋 안 한 변경이 사라지므로)
    const withWt = c.scratch
      ? confirm('빈 작업 공간 폴더와 그 안에 만든 파일도 지울까요?\n되돌릴 수 없어요. 취소를 누르면 폴더는 남겨 둬요.')
      : Boolean(c.worktree) && confirm(`워크트리 폴더와 브랜치 ${c.branch}도 지울까요?\n커밋하지 않은 변경은 사라지고 되돌릴 수 없어요.\n취소를 누르면 워크트리는 남겨 둬요.`);
    try {
      await api.remove(c.id, withWt);
      p.onChatRemoved(c.id);
    } catch (e) {
      p.notify((e as Error).message);
    }
  };

  // 보관함 일괄 삭제: 대화 기록을 지우고, 워크트리·빈 작업 공간이 딸린 대화가 있으면 그 폴더도 지울지 한 번 더 묻는다
  const purgeArchived = async () => {
    const all = p.chats.filter((c) => c.archived);
    if (!all.length) return;
    if (!confirm(`보관함의 대화 ${all.length}개를 모두 지울까요?\nClaude·Codex 쪽 세션 기록은 그대로 남아요.`)) return;
    const withFolders = all.filter((c) => c.scratch || c.worktree);
    const withFiles =
      withFolders.length > 0 &&
      confirm(`이 중 ${withFolders.length}개는 워크트리나 빈 작업 공간 폴더가 있어요. 그 폴더(와 워크트리 브랜치)도 함께 지울까요?\n커밋하지 않은 변경·만든 파일은 사라지고 되돌릴 수 없어요.\n취소를 누르면 폴더는 남겨 둬요.`);
    try {
      const r = await api.purgeArchived(withFiles);
      p.notify(`보관함 대화 ${r.removed}개를 지웠어요`);
      for (const c of all) p.onChatRemoved(c.id);
    } catch (e) {
      p.notify((e as Error).message);
    }
  };

  const chatRow = (c: ChatMeta, depth: number) => {
    const agents = c.agents.length ? c.agents : [c.agent];
    const last = c.lastAgent ?? c.agent;
    return (
      <div
        key={c.id}
        className={`side-item chatrow ${last} ${agents.includes('claude') && agents.includes('codex') ? 'both' : agents[0] === 'codex' ? 'only-codex' : 'only-claude'} ${depth ? 'child' : ''} ${c.archived ? 'archived' : ''} ${(view.type === 'chat' && view.id === c.id) || p.split === c.id ? 'active' : ''}`}
        style={{ '--depth': depth } as CSSProperties}
        title={`${c.title}\n${c.cwd}${c.parentId ? '\n하위 대화' : ''}`}
      >
        {depth > 0 && <span className={`tree-line ${last}`} aria-hidden />}
        <button className="side-hit" onClick={(e) => ((e.metaKey || e.ctrlKey) && p.onChatSide ? p.onChatSide(c.id) : p.onChat(c.id))}>
          <AgentStack agents={agents} last={last} live={c.running} />
          <span className="side-main">
            <span className="side-title">{c.title}</span>
            <span className="side-sub">
              {p.split && (p.split === c.id || (view.type === 'chat' && view.id === c.id)) && (
                <span className="pane-tag">{p.split === c.id ? '오른쪽' : '왼쪽'}</span>
              )}
              <AgentNames agents={agents} last={last} />
              <span className="sep">·</span>
              {c.project}
              {c.branch && <span className="wt-mark" title={`워크트리 · ${c.branch}`}>⑂</span>}
              <span className="sep">·</span>
              {c.running ? <span className="live-text">답변 중</span> : c.lastStatus === 'error' ? <span className="err-text">오류</span> : ago(c.updatedAt)}
            </span>
          </span>
        </button>
        <span className="side-actions">
          {p.onChatSide && p.split !== c.id && (
            <button className="icon-btn" title="옆에 열기 — 화면을 둘로 나눠 오른쪽에 열어요(⌘-클릭과 같아요)" aria-label="옆에 열기" onClick={() => p.onChatSide!(c.id)}>
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
                <path d="M8 2.75v10.5" />
                <path d="M10.2 8h2.3M11.35 6.85v2.3" />
              </svg>
            </button>
          )}
          <button
            className="icon-btn"
            title={c.archived ? '보관함에서 꺼내기' : '보관함으로 옮기기(기록·워크트리는 그대로)'}
            aria-label={c.archived ? '보관함에서 꺼내기' : '보관하기'}
            onClick={() => api.archive(c.id, !c.archived).catch((e) => p.notify(e.message))}
          >
            {c.archived ? (
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M6 4 2.5 7.5 6 11" /><path d="M3 7.5h6.5a4 4 0 0 1 0 8H8" /></svg>
            ) : (
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="1.5" y="2.5" width="13" height="3.5" rx="1" /><path d="M2.75 6v6.5a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1V6" /><path d="M6.5 9h3" /></svg>
            )}
          </button>
          <button className="icon-btn danger" title="지우기" aria-label="지우기" onClick={() => void remove(c)}>
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M2.5 4h11" /><path d="M6 4V2.5h4V4" /><path d="M3.75 4l.7 9a1 1 0 0 0 1 .9h5.1a1 1 0 0 0 1-.9l.7-9" /></svg>
          </button>
        </span>
      </div>
    );
  };
  // 다른 앱 세션: 여기서 이어받은 대화가 있으면 그 대화 쪽에 보이므로 뺀다
  const outside = state.sessions.filter((s) => !state.linked[s.key] && show([s.tool]));

  // 다른 앱 세션 한 줄: 대화 목록에 함께 섞여 보인다(원래 앱 이름·상태로 구분)
  const sessionRow = (s: Session, depth: number) => (
    <div
      key={s.key}
      // 대화 줄(chatrow)과 같은 모양: 왼쪽 색 막대·여백을 맞춰 한 목록으로 보이게
      className={`side-item session chatrow only-${s.tool} ${s.tool} ${depth ? 'child' : ''}`}
      style={{ '--depth': depth } as CSSProperties}
      title={`${s.title}\n${s.cwd}${s.parentTitle ? `\n하위 세션 · 부모: ${s.parentTitle}` : ''}\n눌러서 이 화면에서 이어서 대화`}
    >
      {depth > 0 && <span className="tree-line" aria-hidden />}
      <button className="side-hit" onClick={() => p.onSession(s)}>
        <AgentIcon agent={s.tool} live={s.state === 'running'} done={s.state === 'done'} />
        <span className="side-main">
          <span className="side-title">{s.title}</span>
          <span className="side-sub">
            <span className={`agent-name ${s.tool}`}>
              {s.tool === 'claude' ? 'Claude' : 'Codex'}
              {s.surface === 'cli' ? ' CLI' : ' 앱'}
            </span>
            <span className="sep">·</span>
            {s.project}
            <span className="sep">·</span>
            <span className={`st ${s.state}`}>{STATE_LABEL[s.state] ?? s.state}</span>
          </span>
          {/* 부모가 목록에 없으면(완료 확인 등으로 빠졌으면) 부모 이름을 한 줄로 */}
          {s.parentTitle && !depth && <span className="side-parent">↳ {s.parentTitle}의 하위 세션</span>}
        </span>
      </button>
      <span className="side-actions">
        <button className="icon-btn" title="원래 앱에서 열기" onClick={() => api.focusSession(s.key).catch((e) => p.notify(e.message))}>
          ↗
        </button>
        {s.state === 'done' && (
          <button className="icon-btn" title="확인(목록에서 빼기)" onClick={() => api.ackSession(s.key).catch((e) => p.notify(e.message))}>
            ✓
          </button>
        )}
      </span>
    </div>
  );

  // 대화와 다른 앱 세션을 한 목록으로: 최근 활동 순, 하위 대화·하위 세션은 부모 밑에
  type Row = { kind: 'chat'; c: ChatMeta; at: number } | { kind: 'session'; s: Session; at: number };
  const renderRows = (cs: ChatMeta[], ss: Session[]) => {
    const rows: Row[] = [
      ...cs.map((c) => ({ kind: 'chat' as const, c, at: c.updatedAt })),
      ...ss.map((s) => ({ kind: 'session' as const, s, at: s.lastActivityAt || s.stateSince })),
    ].sort((a, b) => b.at - a.at);
    return nest(
      rows,
      (r) => (r.kind === 'chat' ? r.c.id : r.s.key),
      (r) => (r.kind === 'chat' ? r.c.parentId : r.s.parentKey),
    ).map(({ item: r, depth }) => (r.kind === 'chat' ? chatRow(r.c, depth) : sessionRow(r.s, depth)));
  };
  const flows = filter === 'all' ? state.flows : [];

  const count = (a: AgentName) =>
    p.chats.filter((c) => c.running && (c.lastAgent ?? c.agent) === a).length +
    state.sessions.filter((s) => s.tool === a && s.state === 'running' && !state.linked[s.key]).length;
  const runClaude = count('claude');
  const runCodex = count('codex');

  return (
    <aside
      className={`sidebar ${p.peek ? 'peek' : ''}`}
      // 접혀서 숨어 있을 때는 키보드 이동(Tab)에서도 빠지게
      inert={p.collapsed && !p.peek}
      onMouseEnter={() => p.onHover?.(true)}
      onMouseLeave={() => p.onHover?.(false)}
    >
      <div className="brand">
        {/* 앱 아이콘과 같은 모양: 코랄→보라→청록 맥박선 + 끝의 점 */}
        <div className="logo">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <defs>
              <linearGradient id="pulse-g" x1="0" x2="1" y1="0" y2="0">
                <stop offset="0" stopColor="#FF7A4D" />
                <stop offset="0.35" stopColor="#F472B6" />
                <stop offset="0.65" stopColor="#8B5CF6" />
                <stop offset="1" stopColor="#2DD4BF" />
              </linearGradient>
            </defs>
            <path d="M2.5 13.2h3.6l1.2-1.4 1.2 1.4h1.4l1.8-8.6 2 12 1.6-6.2 1.1 2.8h2.2" stroke="url(#pulse-g)" strokeWidth="2.2" />
            <circle cx="19.6" cy="13.2" r="1.9" fill="#2DD4BF" />
          </svg>
        </div>
        <span>Pulse</span>
        <span className="run-counts">
          {runClaude > 0 && <span className="pill claude" title="Claude Code 실행 중">✳ {runClaude}</span>}
          {runCodex > 0 && <span className="pill codex" title="Codex 실행 중">{'</>'} {runCodex}</span>}
        </span>
        <ThemePicker value={p.theme} onChange={p.onTheme} />
        <button
          className="icon-btn side-collapse"
          title={p.collapsed ? '사이드바 고정 (⌘B)' : '사이드바 접기 (⌘B)'}
          aria-label={p.collapsed ? '사이드바 고정' : '사이드바 접기'}
          onClick={p.onCollapse}
        >
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
            <path d="M6 2.75v10.5" />
          </svg>
        </button>
      </div>

      <button className={`new-btn ${view.type === 'new' ? 'active' : ''}`} onClick={p.onNew}>
        <span className="plus">+</span> 새 채팅
      </button>

      <div className="side-filter" role="tablist" aria-label="에이전트별로 보기">
        {(['all', 'claude', 'codex'] as Filter[]).map((f) => (
          <button key={f} role="tab" aria-selected={filter === f} className={`${f} ${filter === f ? 'on' : ''}`} onClick={() => setFilter(f)}>
            {f === 'all' ? '전체' : f === 'claude' ? '✳ Claude' : '</> Codex'}
          </button>
        ))}
      </div>

      <div className="side-scroll">
        {filter !== 'all' ? (
          <>
            {active.length + outside.length > 0 && <div className="side-label">대화</div>}
            {renderRows(active, outside)}
          </>
        ) : (
          GROUPS.map((g) => {
            const list = active.filter((c) => groupOf(c) === g.key);
            // 다른 앱 세션은 그 에이전트 묶음에 함께 넣는다
            const sessions = g.key === 'both' ? [] : outside.filter((x) => x.tool === g.key);
            if (!list.length && !sessions.length) return null;
            const running = list.filter((c) => c.running).length + sessions.filter((x) => x.state === 'running').length;
            const shut = collapsed[g.key];
            return (
              <div key={g.key} className={`chat-group ${g.key}`}>
                <button className="group-head" onClick={() => setCollapsed((x) => ({ ...x, [g.key]: !x[g.key] }))} aria-expanded={!shut}>
                  <span className={`chev ${shut ? '' : 'open'}`}>▸</span>
                  {g.icon}
                  <span className="group-label">{g.label}</span>
                  {running > 0 && <span className="group-live">{running} 답변 중</span>}
                  <span className="cnt">{list.length + sessions.length}</span>
                </button>
                {!shut && renderRows(list, sessions)}
              </div>
            );
          })
        )}

        {flows.length > 0 && <div className="side-label">오케스트레이션 · Claude 구현 → Codex 리뷰</div>}
        {flows.map((f) => (
          <div key={f.id} className={`side-item flowrow chatrow ${view.type === 'flow' && view.id === f.id ? 'active' : ''}`} title={f.task}>
          <button className="side-hit" onClick={() => p.onFlow(f.id)}>
            <span className="agent-stack two">
              <AgentIcon agent="claude" size="sm" live={f.status === 'running' && (f.step === 'implement' || f.step === 'fix')} />
              <AgentIcon agent="codex" size="sm" live={f.status === 'running' && f.step === 'review'} />
            </span>
            <span className="side-main">
              <span className="side-title">{f.task}</span>
              <span className="side-sub">
                <span className={`flow-state ${f.status}`}>{FLOW_LABEL[f.status]}</span>
                <span className="sep">·</span>
                {f.project}
              </span>
            </span>
          </button>
          <span className="side-actions">
            {f.status !== 'running' && (
              <button className="icon-btn" title="목록에서 숨기기(워크트리·기록은 남아요)" aria-label="숨기기" onClick={() => api.hideFlow(f.id).catch((e) => p.notify(e.message))}>
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M2 2l12 12" /><path d="M6.6 3.7A6.6 6.6 0 0 1 8 3.5c4.1 0 6.5 4.5 6.5 4.5a11 11 0 0 1-1.9 2.5M10.3 12A6.3 6.3 0 0 1 8 12.5C3.9 12.5 1.5 8 1.5 8a11.4 11.4 0 0 1 2.6-3" /></svg>
              </button>
            )}
            <button
              className="icon-btn danger"
              title={f.status === 'running' ? '멈추고 지우기' : '지우기(워크트리·브랜치·기록)'}
              aria-label="지우기"
              onClick={async () => {
                if (await confirmDiscardFlow(f, p.notify)) p.onFlowRemoved(f.id);
              }}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M2.5 4h11" /><path d="M6 4V2.5h4V4" /><path d="M3.75 4l.7 9a1 1 0 0 0 1 .9h5.1a1 1 0 0 0 1-.9l.7-9" /></svg>
            </button>
          </span>
          </div>
        ))}

        {archived.length > 0 && (
          <div className="archive">
            <div className="archive-head">
              <button className="side-label archive-toggle" onClick={() => setShowArchive((v) => !v)} aria-expanded={showArchive}>
                <span className={`chev ${showArchive ? 'open' : ''}`}>▸</span> 보관함 <span className="cnt">{archived.length}</span>
              </button>
              <button className="archive-purge" title="보관함의 대화를 모두 지우기" onClick={() => void purgeArchived()}>
                모두 지우기
              </button>
            </div>
            {showArchive && archived.map((c) => chatRow(c, 0))}
          </div>
        )}

        {chats.length === 0 && outside.length === 0 && flows.length === 0 && (
          <div className="side-empty">
            {filter === 'all' ? '아직 대화가 없어요. 새 채팅으로 시작해 보세요.' : `${filter === 'claude' ? 'Claude Code' : 'Codex'} 대화·세션이 없어요.`}
          </div>
        )}
      </div>
      {/* 사용량 미니 막대: 누르면 사용량 화면 */}
      <button className={`usage-mini ${view.type === 'usage' ? 'active' : ''}`} onClick={p.onUsage} title="사용량 보기">
        {(['claude', 'codex'] as AgentName[]).map((a) => {
          const u = p.usage?.[a];
          const w = u?.windows ?? [];
          // 가장 빠듯한 한도를 보여 준다
          const top = w.length ? w.reduce((x, y) => (y.percent > x.percent ? y : x)) : undefined;
          return (
            <span key={a} className={`um-row ${a}`}>
              <AgentIcon agent={a} size="sm" />
              <span className="um-track">
                <i className={top && top.percent >= 85 ? 'hot' : top && top.percent >= 60 ? 'warm' : ''} style={{ width: `${top ? Math.min(100, top.percent) : 0}%` }} />
              </span>
              <span className="um-val">{top ? `${Math.round(top.percent)}%` : '–'}</span>
              <span className="um-lbl">{top?.label ?? ''}</span>
            </span>
          );
        })}
      </button>
    </aside>
  );
}
