import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { AGENT_LABEL, api, type AgentName, type Chat, type ChatMeta, type HandoffMode, type ModelOptions, type Permission, type State } from './api';
import { Composer } from './Composer';
import { Message } from './Message';
import { AgentIcon } from './AgentIcon';
import { Switch } from './Dropdown';
import { SidePanel } from './SidePanel';
import { SideChat } from './SideChat';

export function ChatView(p: {
  chat: Chat;
  meta?: ChatMeta;
  state: State;
  notify: (m: string) => void;
  onDeleted: () => void;
  onOpenChat: (id: string) => void;
  parentTitle?: string;
  models?: ModelOptions;
  /** 불러온 대화들(사이드 채팅을 찾는다)과 대화 불러오기 */
  cache: Record<string, Chat>;
  loadChat: (id: string) => void;
  /** 분할창에서 이 창 닫기 */
  onClosePane?: () => void;
  /** 분할창에서 다른 쪽이 오른쪽 패널을 쓰고 있으면 true(이쪽 패널은 닫힌다) */
  panelLocked?: boolean;
  /** 이쪽에서 오른쪽 패널을 열었다고 알린다 */
  onPanelOpen?: () => void;
}) {
  const { chat } = p;
  const [agent, setAgent] = useState<AgentName>(chat.agent);
  const [perm, setPerm] = useState<Permission>(chat.permission);
  const [models, setModels] = useState<Partial<Record<AgentName, string>>>(chat.models ?? {});
  const [chrome, setChrome] = useState(Boolean(chat.chrome));
  const [viaApp, setViaApp] = useState(Boolean(chat.viaApp));
  const [menu, setMenu] = useState(false);
  // 하위 대화 만들기 창
  const [childOpen, setChildOpen] = useState(false);
  const [more, setMore] = useState(false);
  const [childText, setChildText] = useState('');
  const [childAgent, setChildAgent] = useState<AgentName>(chat.agent);
  const [childWt, setChildWt] = useState(() => localStorage.getItem('child-worktree') !== '0');
  useEffect(() => localStorage.setItem('child-worktree', childWt ? '1' : '0'), [childWt]);
  const spawn = async () => {
    const text = childText.trim();
    if (!text) return;
    try {
      const r = await api.spawn(chat.id, { agent: childAgent, permission: perm, text, worktree: childWt, model: models[childAgent] ?? '', chrome });
      setChildOpen(false);
      setChildText('');
      p.onOpenChat(r.id);
    } catch (e) {
      p.notify((e as Error).message);
    }
  };
  // 오른쪽 패널: 작업 상태(브랜치·바뀐 코드) 또는 사이드 채팅. 열린 탭·너비를 기억한다
  const [panel, setPanel] = useState<'work' | 'side' | null>(() => {
    const v = localStorage.getItem('panel-open');
    return v === 'side' ? 'side' : v === '1' || v === 'work' ? 'work' : null;
  });
  useEffect(() => localStorage.setItem('panel-open', panel ?? '0'), [panel]);
  // 분할창에서는 오른쪽 패널을 한쪽만 연다: 이쪽에서 열면 알리고, 다른 쪽이 열면 이쪽은 닫는다
  useEffect(() => {
    if (panel && !p.panelLocked) p.onPanelOpen?.();
  }, [panel]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (p.panelLocked) setPanel(null);
  }, [p.panelLocked]);
  const togglePanel = (t: 'work' | 'side') => {
    if (p.panelLocked) p.onPanelOpen?.();
    setPanel((v) => (v === t && !p.panelLocked ? null : t));
  };
  // 사이드 채팅: 이 대화를 갈라 따로 묻는 숨은 대화
  const [sideId, setSideId] = useState(chat.sideId);
  const sideChat = sideId ? p.cache[sideId] : undefined;
  useEffect(() => {
    if (panel === 'side' && sideId && !p.cache[sideId]) p.loadChat(sideId);
  }, [panel, sideId]); // eslint-disable-line react-hooks/exhaustive-deps
  const [panelW, setPanelW] = useState(() => Number(localStorage.getItem('panel-w')) || 460);
  const split = useRef<HTMLDivElement>(null);
  const startResize = (e: ReactPointerEvent) => {
    e.preventDefault();
    const right = split.current?.getBoundingClientRect().right ?? window.innerWidth;
    const move = (ev: PointerEvent) => setPanelW(Math.round(Math.min(Math.max(right - ev.clientX, 320), window.innerWidth * 0.65)));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing');
      setPanelW((w) => {
        localStorage.setItem('panel-w', String(w));
        return w;
      });
    };
    document.body.classList.add('resizing');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  // 입력창은 대화 위에 떠 있다: 그 높이만큼 대화 아래쪽에 여백을 줘서 마지막 글이 가려지지 않게
  const composerRef = useRef<HTMLDivElement>(null);
  const [composerH, setComposerH] = useState(140);
  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setComposerH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [note, setNote] = useState('');
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(chat.title);
  const [naming, setNaming] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  // 대화를 열 때 있던 항목 수: 이 항목들만 차례로 등장시키고, 이후 새로 붙는 항목은 바로 등장
  const initialCount = useRef(chat.items.length);
  const stick = useRef(true);

  const running = p.meta?.running ?? chat.items.some((i) => i.kind === 'agent' && i.status === 'running');
  const lastAgentItem = [...chat.items].reverse().find((i) => i.kind === 'agent');
  const lastAgent = lastAgentItem?.agent ?? chat.agent;
  const usedAgents = [...new Set(chat.items.flatMap((i) => (i.kind === 'agent' && i.agent ? [i.agent] : [])))];
  const other: AgentName = lastAgent === 'claude' ? 'codex' : 'claude';

  // 다른 앱에서 아직 실행 중인 세션이면 보기만 한다(두 곳에서 동시에 쓰면 기록이 꼬인다)
  const sourceSession = chat.source ? p.state.sessions.find((s) => s.tool === chat.source!.tool && s.id === chat.source!.id) : undefined;
  // 앱에서 열기: 이 대화에 세션이 있는 에이전트만(마지막에 답한 에이전트를 먼저)
  const appTargets = (['claude', 'codex'] as AgentName[])
    .filter((a) => (a === 'claude' ? chat.claudeSession : chat.codexThread))
    .sort((a) => (a === lastAgent ? -1 : 1));
  const openApp = async (a: AgentName) => {
    setMore(false);
    try {
      await api.openInApp(chat.id, a);
      p.notify(`${a === 'claude' ? 'Claude' : 'Codex'} 앱에서 열었어요`);
    } catch (e) {
      p.notify((e as Error).message);
    }
  };

  // 답변이 멈췄거나 오류로 끝났으면 걸어 둔 말을 자동으로 보내지 않는다 — 그 이유를 입력창에 보여 준다
  const queuePaused =
    !running && (p.meta?.queue?.length ?? 0) > 0
      ? lastAgentItem?.status === 'error'
        ? '답변이 오류로 끝나서 걸어 둔 말을 보내지 않고 기다려요'
        : lastAgentItem?.status === 'stopped'
          ? '답변을 멈춰서 걸어 둔 말을 보내지 않고 기다려요'
          : '걸어 둔 말이 아직 보내지지 않았어요'
      : undefined;
  const busyElsewhere = !running && sourceSession && (sourceSession.state === 'running' || sourceSession.state === 'waiting');

  useEffect(() => setTitle(p.meta?.title ?? chat.title), [p.meta?.title, chat.title]);

  // 스크롤 막대 너비: 메시지 영역은 그만큼 좁아져 가운데가 왼쪽으로 옮겨 간다. 입력창도 같은 만큼 비켜 가운데를 맞춘다
  const [sbw, setSbw] = useState(0);
  // 맨 아래를 보고 있을 때만 새 글을 따라 내려간다
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
    if (el) setSbw(el.offsetWidth - el.clientWidth);
  });

  const handoff = async (mode: HandoffMode) => {
    setMenu(false);
    try {
      await api.handoff(chat.id, { to: other, mode, note, permission: perm, model: models[other] ?? '', chrome, viaApp });
      setAgent(other);
      setNote('');
      stick.current = true;
    } catch (e) {
      p.notify((e as Error).message);
    }
  };

  const hasAgentReply = chat.items.some((i) => i.kind === 'agent' && i.status !== 'running');

  const panelTabs = (
    <div className="sp-tabs" role="tablist" aria-label="오른쪽 패널">
      <button role="tab" aria-selected={panel === 'side'} className={panel === 'side' ? 'on' : ''} onClick={() => setPanel('side')}>
        사이드 채팅
        {sideChat?.items.some((i) => i.kind === 'agent' && i.status === 'running') && <span className="sp-live" aria-label="답변 중" />}
      </button>
      <button role="tab" aria-selected={panel === 'work'} className={panel === 'work' ? 'on' : ''} onClick={() => setPanel('work')}>
        작업 상태
      </button>
    </div>
  );

  return (
    <div className="chat">
      <header className={`chat-head ${lastAgent}`}>
        <div className="chat-title">
          {/* 1줄: 제목 */}
          <div className="title-line">
            {chat.parentId && (
              <button className="parent-link" onClick={() => p.onOpenChat(chat.parentId!)} title="부모 대화로 가기">
                ↰ {p.parentTitle ?? '부모 대화'}
              </button>
            )}
            {editing ? (
              <input
                autoFocus
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onBlur={() => {
                  setEditing(false);
                  void api.rename(chat.id, title);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) (e.target as HTMLInputElement).blur();
                }}
              />
            ) : (
              <h2 onDoubleClick={() => setEditing(true)} title="두 번 눌러 이름 바꾸기">
                {title}
              </h2>
            )}
            {naming && <span className="title-naming" role="status">이름 짓는 중…</span>}
          </div>
          {/* 2줄: 폴더 · 브랜치 · 에이전트(작게) */}
          <div className="head-meta">
            <button className="meta-item path" onClick={() => api.reveal(chat.cwd).catch((e) => p.notify(e.message))} title={`${chat.cwd}\n눌러서 폴더 열기`}>
              {chat.project}
            </button>
            {chat.branch && (
              <span className="meta-item branch" title={`워크트리 ${chat.cwd}\n원래 저장소 ${chat.repo}\n브랜치 ${chat.branch}`}>
                <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
                  <circle cx="4" cy="3.5" r="1.6" />
                  <circle cx="4" cy="12.5" r="1.6" />
                  <circle cx="12" cy="6" r="1.6" />
                  <path d="M4 5.1v5.8M12 7.6c0 2.4-3 2.6-6.6 4" />
                </svg>
                {chat.branch}
              </span>
            )}
            {(usedAgents.length ? usedAgents : [chat.agent]).map((a) => (
              <span
                key={a}
                className={`meta-item head-agent ${a} ${a === lastAgent ? 'cur' : ''}`}
                title={`${a === 'claude' ? `Claude Code 세션 ${chat.claudeSession ?? '(아직 없음)'}` : `Codex 스레드 ${chat.codexThread ?? '(아직 없음)'}`}${a === lastAgent ? `\n${running ? '지금 답변 중' : '마지막으로 답한 에이전트'}` : ''}`}
              >
                <AgentIcon agent={a} size="sm" live={running && lastAgentItem?.status === 'running' && a === lastAgent} />
                {AGENT_LABEL[a]}
                {a === lastAgent && running && <em>답변 중</em>}
              </span>
            ))}
            {chat.source && <span className="meta-item">{chat.source.tool === 'claude' ? 'Claude' : 'Codex'} 앱에서 가져옴</span>}
          </div>
        </div>
        <div className="head-actions">
          {/* 오른쪽 패널 켜기: 아이콘만(이름은 툴팁) */}
          <div className="panel-toggles" role="group" aria-label="오른쪽 패널">
            <button
              className={`head-icon ${panel === 'side' ? 'on' : ''}`}
              onClick={() => togglePanel('side')}
              title="사이드 채팅 — 본 대화는 그대로 두고 따로 물어보기"
              aria-label="사이드 채팅"
              aria-pressed={panel === 'side'}
            >
              <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M2.5 3.5h7a1.5 1.5 0 0 1 1.5 1.5v4a1.5 1.5 0 0 1-1.5 1.5H6l-2.5 2v-2h-1A1.5 1.5 0 0 1 1 9V5a1.5 1.5 0 0 1 1.5-1.5Z" />
                <path d="M13 6.5h.5A1.5 1.5 0 0 1 15 8v3.5a1.5 1.5 0 0 1-1.5 1.5H13v1.5L11 13" />
              </svg>
            </button>
            <button
              className={`head-icon ${panel === 'work' ? 'on' : ''}`}
              onClick={() => togglePanel('work')}
              title="작업 상태 — 브랜치 상태와 바뀐 코드 보기"
              aria-label="작업 상태"
              aria-pressed={panel === 'work'}
            >
              <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
                <path d="M10 2.75v10.5" />
              </svg>
            </button>
          </div>
          <div className="handoff">
            <button className={`btn handoff-btn ${other}`} disabled={running || !hasAgentReply || Boolean(busyElsewhere)} onClick={() => setMenu((v) => !v)} title={!hasAgentReply ? '답변이 하나 이상 있어야 넘길 수 있어요' : ''}>
              ⇄ {AGENT_LABEL[other]}에게 넘기기 ▾
            </button>
            {menu && (
              <div className="menu" onMouseLeave={() => setMenu(false)}>
                <div className="menu-head">
                  {AGENT_LABEL[lastAgent]} → <b className={other}>{AGENT_LABEL[other]}</b>
                </div>
                <textarea className="menu-note" placeholder="덧붙일 말(선택) — 예: 에러 처리 위주로 봐 줘" value={note} onChange={(e) => setNote(e.target.value)} rows={2} />
                <button className="menu-item" onClick={() => void handoff('review')}>
                  <b>리뷰 요청</b>
                  <span>바뀐 내용을 읽기 전용으로 검토하고 고칠 점을 정리해요</span>
                </button>
                <button className="menu-item" onClick={() => void handoff('continue')}>
                  <b>이어서 작업</b>
                  <span>지금까지의 요청과 결과를 넘겨받아 남은 작업을 계속해요 ({perm === 'read' ? '읽기 전용' : perm === 'edit' ? '수정 허용' : '전체 허용'})</span>
                </button>
              </div>
            )}
          </div>
          {/* 더 보기: 앱에서 열기 · 하위 대화 · 지우기 */}
          <div className="handoff">
            <button
              className={`head-icon ${more || childOpen ? 'on' : ''}`}
              onClick={() => {
                setChildOpen(false);
                setMore((v) => !v);
              }}
              title="더 보기"
              aria-label="더 보기"
              aria-expanded={more}
            >
              <svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden>
                <circle cx="3.5" cy="8" r="1.3" />
                <circle cx="8" cy="8" r="1.3" />
                <circle cx="12.5" cy="8" r="1.3" />
              </svg>
            </button>
            {more && (
              <div className="menu more-menu" onMouseLeave={() => setMore(false)} onKeyDown={(e) => e.key === 'Escape' && setMore(false)}>
                {sourceSession ? (
                  <button
                    className="menu-row"
                    onClick={() => {
                      setMore(false);
                      api.focusSession(sourceSession.key).catch((e) => p.notify(e.message));
                    }}
                  >
                    <span className="menu-ico">↗</span>원래 앱에서 열기
                  </button>
                ) : (
                  appTargets.map((a) => (
                    <button
                      key={a}
                      className="menu-row"
                      disabled={running}
                      title={running ? '답변이 끝나거나 멈춘 뒤에 열 수 있어요(두 곳에서 동시에 이어 가면 기록이 꼬여요)' : '앱에서 이 대화를 이어 가요. 연 뒤 여기서 다시 보내면 대화를 갈라(fork) 따로 이어 가요.'}
                      onClick={() => void openApp(a)}
                    >
                      <span className="menu-ico"><AgentIcon agent={a} size="sm" /></span>
                      {a === 'claude' ? 'Claude 앱' : 'Codex 앱'}에서 열기
                      <span className="menu-hint">↗</span>
                    </button>
                  ))
                )}
                <button
                  className="menu-row"
                  title="이 대화에서 갈라진 하위 대화를 만들어 일을 나눠 맡겨요"
                  onClick={() => {
                    setMore(false);
                    setChildOpen(true);
                  }}
                >
                  <span className="menu-ico">⑂</span>하위 대화 만들기…
                </button>
                <div className="menu-sep" />
                <button
                  className="menu-row"
                  disabled={naming}
                  title="지금까지 보낸 요청을 보고 짧은 이름을 새로 지어요"
                  onClick={() => {
                    setMore(false);
                    setNaming(true);
                    api
                      .retitle(chat.id)
                      .then((r) => p.notify(`이름을 ‘${r.title}’(으)로 바꿨어요`))
                      .catch((e) => p.notify(e.message))
                      .finally(() => setNaming(false));
                  }}
                >
                  <span className="menu-ico">✦</span>이름 새로 짓기
                </button>
                <button
                  className="menu-row"
                  onClick={() => {
                    setMore(false);
                    setEditing(true);
                  }}
                >
                  <span className="menu-ico">✎</span>이름 직접 바꾸기
                </button>
                <div className="menu-sep" />
                <button
                  className="menu-row danger"
                  title="이 대화 지우기(에이전트 세션 기록은 남아요)"
                  onClick={async () => {
                    setMore(false);
              if (!confirm('이 대화를 목록에서 지울까요? Claude·Codex 쪽 세션 기록은 그대로 남아요.')) return;
              // 워크트리 대화면 작업 공간도 지울지 한 번 더 묻는다(커밋 안 한 변경이 사라지므로)
              const withWt = chat.scratch
                ? confirm('빈 작업 공간 폴더와 그 안에 만든 파일도 지울까요?\n되돌릴 수 없어요. 취소를 누르면 폴더는 남겨 둬요.')
                : Boolean(p.meta?.worktree) && confirm(`워크트리 폴더와 브랜치 ${chat.branch}도 지울까요?\n커밋하지 않은 변경은 사라지고 되돌릴 수 없어요.\n취소를 누르면 워크트리는 남겨 둬요.`);
              await api.remove(chat.id, withWt);
              p.onDeleted();
            }}
                >
                  <span className="menu-ico">
                    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M2.5 4h11" /><path d="M6 4V2.5h4V4" /><path d="M3.75 4l.7 9a1 1 0 0 0 1 .9h5.1a1 1 0 0 0 1-.9l.7-9" /></svg>
                  </span>
                  대화 지우기
                </button>
              </div>
            )}
            {childOpen && (
              <div className="menu child-menu" onKeyDown={(e) => e.key === 'Escape' && setChildOpen(false)}>
                <div className="menu-head">하위 대화 만들기 · 끝나면 이 대화에 결과가 와요</div>
                <textarea
                  autoFocus
                  className="menu-note"
                  rows={3}
                  placeholder="맡길 일 — 예: 이 기능 테스트 코드를 따로 작성해 줘"
                  value={childText}
                  onChange={(e) => setChildText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) void spawn();
                  }}
                />
                <div className="child-opts">
                  <div className={`seg mini ${childAgent}`} role="radiogroup" aria-label="하위 대화 에이전트">
                    <span className="seg-thumb" aria-hidden />
                    {(['claude', 'codex'] as AgentName[]).map((a) => (
                      <button key={a} role="radio" aria-checked={childAgent === a} className={`seg-btn ${a} ${childAgent === a ? 'on' : ''}`} onClick={() => setChildAgent(a)}>
                        {a === 'claude' ? 'Claude' : 'Codex'}
                      </button>
                    ))}
                  </div>
                  <Switch checked={childWt} onChange={setChildWt} label="워크트리" title="켜면 하위 대화만의 워크트리·브랜치에서 작업해요(부모 대화 요약을 함께 보내요). 끄면 같은 폴더에서 부모 대화를 그대로 이어받아요." />
                  <span className="grow" />
                  <button className={`btn send ${childAgent}`} disabled={!childText.trim()} onClick={() => void spawn()}>
                    만들기 ⌘↵
                  </button>
                </div>
                <div className="child-hint">
                  {childWt ? '새 워크트리에서 작업 · 부모 대화의 최근 요청과 마지막 답변을 요약해 보내요' : '같은 폴더에서 작업 · 부모 대화를 그대로 이어받아요(같은 파일을 함께 고칠 수 있으니 주의)'}
                </div>
              </div>
            )}
          </div>
          {p.onClosePane && (
            <button className="head-icon pane-close" onClick={p.onClosePane} title="이 창 닫기(다른 쪽 대화가 한 창으로 보여요)" aria-label="이 창 닫기">
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden>
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          )}
        </div>
      </header>

      <div className="chat-split" ref={split}>
      <div className="chat-main" style={{ '--composer-h': `${composerH}px`, '--sbw': `${sbw}px` } as CSSProperties}>
      <div
        className="messages"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="messages-inner" aria-live="polite">
          {chat.items.map((it, n) => (
            <Message key={it.id} item={it} order={n < initialCount.current ? Math.max(0, 8 - (initialCount.current - 1 - n)) : 0} onOpenChat={p.onOpenChat} />
          ))}
        </div>
      </div>

      <div className="composer-wrap" ref={composerRef}>
        {busyElsewhere && <div className="banner">이 세션은 원래 앱에서 아직 실행 중이에요. 끝나면 여기서 이어서 말할 수 있어요.</div>}
        <Composer
          cwd={chat.cwd}
          model={models[agent] ?? ''}
          onModel={(m) => setModels((x) => ({ ...x, [agent]: m }))}
          modelOptions={p.models}
          chrome={chrome}
          onChrome={setChrome}
          viaApp={viaApp}
          onViaApp={setViaApp}
          agent={agent}
          onAgent={setAgent}
          permission={perm}
          onPermission={setPerm}
          running={running}
          onStop={() => api.stop(chat.id).catch((e) => p.notify(e.message))}
          disabledReason={busyElsewhere ? '원래 앱에서 실행 중이라 보기만 할 수 있어요' : undefined}
          queue={p.meta?.queue}
          queuePaused={queuePaused}
          onUnqueue={(id, send) => {
            if (send) stick.current = true;
            api.unqueue(chat.id, id, send).catch((e) => p.notify(e.message));
          }}
          onSend={async (text, mode, images, files, folders) => {
            try {
              stick.current = true;
              await api.send(chat.id, { agent, permission: perm, text, images, files, folders, model: models[agent] ?? '', chrome, viaApp, mode });
            } catch (e) {
              p.notify((e as Error).message);
              throw e;
            }
          }}
        />
      </div>
      </div>
      {panel && (
        <div className="sp-wrap" style={{ width: panelW }}>
          <div className="sp-resize" onPointerDown={startResize} title="끌어서 너비 바꾸기" aria-hidden />
          {panel === 'work' ? (
            <SidePanel chatId={chat.id} running={running} onClose={() => setPanel(null)} notify={p.notify} head={panelTabs} />
          ) : (
            <SideChat
              parentId={chat.id}
              chat={sideChat}
              defaultAgent={lastAgent}
              model={(a) => models[a] ?? ''}
              onCreated={(id) => {
                setSideId(id);
                p.loadChat(id);
              }}
              onReset={() => setSideId(undefined)}
              notify={p.notify}
              head={panelTabs}
              onClose={() => setPanel(null)}
            />
          )}
        </div>
      )}
      </div>
    </div>
  );
}
