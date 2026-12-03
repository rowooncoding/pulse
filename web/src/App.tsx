import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, connectEvents, type Chat, type ChatItem, type ChatMeta, type ModelOptions, type State, type Usage } from './api';
import { UsageView } from './UsageView';
import { Sidebar } from './Sidebar';
import { ChatView } from './ChatView';
import { NewChat } from './NewChat';
import { FlowView } from './FlowView';
import { XMAS_SCENE_URL, applyTheme, loadTheme, type ThemeId } from './themes';

export type View = { type: 'new' } | { type: 'chat'; id: string } | { type: 'flow'; id: string } | { type: 'usage' };

const EMPTY: State = { at: 0, sessions: [], conflicts: [], flows: [], repos: [], linked: {} };

/** 분할창: 왼쪽은 지금 화면(view), 오른쪽은 대화 하나. 이 너비보다 좁으면 나누지 않는다 */
const SPLIT_MIN = 860;
type Pane = 'main' | 'split';

export function App() {
  const [state, setState] = useState<State>(EMPTY);
  const [chats, setChats] = useState<ChatMeta[]>([]);
  const [view, setView] = useState<View>({ type: 'new' });
  const [cache, setCache] = useState<Record<string, Chat>>({});
  const [connected, setConnected] = useState(true);
  const [toast, setToast] = useState<string>();
  const [models, setModels] = useState<ModelOptions>();
  const [theme, setTheme] = useState<ThemeId>(loadTheme);
  // 사이드바 접기: 기억해 두고, ⌘B·⌘\ 로도 접고 편다
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem('side-hidden') === '1';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('side-hidden', collapsed ? '1' : '0');
    } catch {
      // 저장 못 해도 이번 실행에는 적용
    }
  }, [collapsed]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 'b' || e.key === 'B' || e.key === '\\')) {
        e.preventDefault();
        setCollapsed((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // 접힌 채 왼쪽 끝이나 펼치기 버튼에 마우스를 올리면 목록을 잠깐 띄운다(벗어나면 0.25초 뒤 닫힘)
  const [peek, setPeek] = useState(false);
  const peekTimer = useRef<number | undefined>(undefined);
  const hover = useCallback((inside: boolean) => {
    window.clearTimeout(peekTimer.current);
    if (inside) setPeek(true);
    else peekTimer.current = window.setTimeout(() => setPeek(false), 250);
  }, []);
  useEffect(() => {
    if (!collapsed) setPeek(false);
  }, [collapsed]);
  useEffect(() => applyTheme(theme), [theme]);
  // 사이드바 아래 작은 사용량 막대: 3분마다 새로(서버는 60초 동안 저장값을 쓴다)
  const [usage, setUsage] = useState<Usage>();
  useEffect(() => {
    const load = () => api.usage().then(setUsage).catch(() => {});
    load();
    const t = setInterval(load, 180_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    api.models().then(setModels).catch(() => {});
  }, []);
  const toastTimer = useRef<number | undefined>(undefined);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(undefined), 4000);
  }, []);

  useEffect(
    () =>
      connectEvents({
        state: setState,
        chats: setChats,
        connected: setConnected,
        item: ({ chatId, item }) =>
          setCache((prev) => {
            const c = prev[chatId];
            if (!c) return prev;
            const i = c.items.findIndex((x) => x.id === item.id);
            const items: ChatItem[] = i >= 0 ? c.items.map((x, n) => (n === i ? item : x)) : [...c.items, item];
            return { ...prev, [chatId]: { ...c, items } };
          }),
      }),
    [],
  );

  // ── 분할창: 오른쪽 대화, 지금 입력하는 쪽, 오른쪽 패널(사이드 채팅·작업 상태)을 연 쪽, 나누는 비율 ──
  const [split, setSplit] = useState<string | null>(null);
  const [focus, setFocus] = useState<Pane>('main');
  const [panelPane, setPanelPane] = useState<Pane>('main');
  const [ratio, setRatio] = useState(() => {
    const r = Number(localStorage.getItem('split-ratio'));
    return r >= 0.25 && r <= 0.75 ? r : 0.5;
  });
  const mainRef = useRef<HTMLElement>(null);
  const viewChat = view.type === 'chat' ? view.id : null;

  // 대화 전체 기록을 받아 둔다(이후로는 실시간 이벤트로 갱신)
  const fetchChat = useCallback(
    async (id: string) => {
      try {
        const c = await api.chat(id);
        setCache((prev) => ({ ...prev, [id]: c }));
      } catch (e) {
        notify(String((e as Error).message));
      }
    },
    [notify],
  );

  /** 정한 쪽에 대화를 연다. 다른 쪽에 이미 열려 있으면 그쪽으로 옮겨 간다(같은 대화를 두 번 띄우지 않는다) */
  const openIn = useCallback(
    (pane: Pane, id: string) => {
      if (split && pane === 'split') {
        if (viewChat === id) return setFocus('main');
        setSplit(id);
        setFocus('split');
      } else {
        if (split === id) return setFocus('split');
        setView({ type: 'chat', id });
        setFocus('main');
      }
      void fetchChat(id);
    },
    [split, viewChat, fetchChat],
  );
  // 사이드바·알림에서 연 대화는 지금 입력하던 쪽에 연다
  const openChat = useCallback((id: string) => openIn(split ? focus : 'main', id), [openIn, split, focus]);

  /** 옆에 열기(⌘-클릭·사이드바 버튼): 오른쪽 창에 연다 */
  const openSide = useCallback(
    (id: string) => {
      if (viewChat === id && !split) return notify('이미 열려 있는 대화예요. 다른 대화를 옆에 열어 주세요.');
      const w = mainRef.current?.clientWidth ?? window.innerWidth;
      if (!split && w < SPLIT_MIN) return notify(`창이 좁아서 나눌 수 없어요. 창을 ${SPLIT_MIN}px 이상으로 넓혀 주세요.`);
      if (viewChat === id) {
        // 왼쪽에 있던 대화를 오른쪽으로 보내면 왼쪽은 오른쪽에 있던 대화로 바꾼다
        setView({ type: 'chat', id: split! });
      }
      setSplit(id);
      setFocus('split');
      void fetchChat(id);
    },
    [viewChat, split, notify, fetchChat],
  );

  /** 한쪽 닫기: 왼쪽을 닫으면 오른쪽 대화가 왼쪽(한 창)으로 온다 */
  const closePane = useCallback(
    (pane: Pane) => {
      if (!split) return;
      if (pane === 'main') setView({ type: 'chat', id: split });
      setSplit(null);
      setFocus('main');
      setPanelPane('main');
    },
    [split],
  );

  // 가운데 경계 끌기
  const startSplitDrag = (e: { preventDefault: () => void }) => {
    e.preventDefault();
    const box = mainRef.current?.getBoundingClientRect();
    if (!box) return;
    const move = (ev: PointerEvent) => setRatio(Math.min(0.75, Math.max(0.25, (ev.clientX - box.left) / box.width)));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('split-dragging');
      setRatio((r) => {
        try {
          localStorage.setItem('split-ratio', String(r));
        } catch {
          // 저장 못 해도 이번 실행에는 적용
        }
        return r;
      });
    };
    document.body.classList.add('split-dragging');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // 화면을 바꾸지 않고 대화만 불러 둔다(사이드 채팅). 이후로는 실시간 이벤트로 갱신된다
  const loadChat = useCallback(
    (id: string) => {
      api
        .chat(id)
        .then((c) => setCache((prev) => ({ ...prev, [id]: c })))
        .catch((e) => notify(String((e as Error).message)));
    },
    [notify],
  );

  // 앱(Swift)이 알림을 눌렀을 때 대화를 열 수 있게 열어 둔다
  useEffect(() => {
    (window as unknown as { aiStatusOpen?: (id: string) => void }).aiStatusOpen = (id) => void openChat(id);
  }, [openChat]);

  // 대화 목록이 바뀌면(제목·에이전트 세션 등) 열려 있는 대화 정보를 맞춘다
  const meta = useMemo(() => Object.fromEntries(chats.map((c) => [c.id, c])), [chats]);

  /** 한쪽 창의 대화. 분할 중이면 닫기 버튼을 달고, 오른쪽 패널은 한쪽에서만 열린다 */
  const chatView = (pane: Pane, id: string) => (
    <ChatView
      key={id}
      chat={cache[id]}
      meta={meta[id]}
      state={state}
      notify={notify}
      onDeleted={() => (split ? closePane(pane === 'main' ? 'main' : 'split') : setView({ type: 'new' }))}
      onOpenChat={(x) => openIn(pane, x)}
      models={models}
      parentTitle={cache[id].parentId ? meta[cache[id].parentId!]?.title : undefined}
      cache={cache}
      loadChat={loadChat}
      onClosePane={split ? () => closePane(pane) : undefined}
      panelLocked={Boolean(split) && panelPane !== pane}
      onPanelOpen={() => {
        setPanelPane(pane);
        // 오른쪽 패널까지 들어가기엔 좁은 쪽이면 그쪽을 넓힌다(대화와 패널이 둘 다 읽히게)
        const w = (mainRef.current?.clientWidth ?? 0) * (pane === 'main' ? ratio : 1 - ratio);
        if (split && w < 780) setRatio(pane === 'main' ? 0.64 : 0.36);
      }}
    />
  );

  const leftContent = (
    <>
      {view.type === 'new' && <NewChat models={models} repos={state.repos} onCreated={(id) => openIn('main', id)} onFlowStarted={() => notify('자동 교차 리뷰를 시작했어요. 왼쪽 오케스트레이션에서 볼 수 있어요.')} notify={notify} />}
      {view.type === 'chat' && cache[view.id] && chatView('main', view.id)}
      {view.type === 'chat' && !cache[view.id] && <div className="empty">불러오는 중…</div>}
      {view.type === 'usage' && <UsageView notify={notify} />}
      {view.type === 'flow' && <FlowView flow={state.flows.find((f) => f.id === view.id)} notify={notify} onRemoved={() => setView({ type: 'new' })} />}
    </>
  );

  return (
    <div className={`app ${collapsed ? 'side-collapsed' : ''}`}>
      {/* 뒤쪽 오로라: 코랄(Claude)·보라·청록(Codex) 빛이 천천히 떠다닌다 */}
      <div className="aurora" aria-hidden>
        <span className="a1" />
        <span className="a2" />
        <span className="a3" />
        <span className="grain" />
      </div>
      {/* 크리스마스 테마 배경: 그림 + 세 겹으로 내리는 눈 + 아래에 쌓인 눈(테마가 xmas일 때만 보인다) */}
      {theme === 'xmas' && (
        <div className="xmas" aria-hidden>
          <div className="xmas-scene" style={{ backgroundImage: `url("${XMAS_SCENE_URL}")` }} />
          <div className="xmas-shade" />
          <div className="snow s1" />
          <div className="snow s2" />
          <div className="snow s3" />
          <div className="snow-pile" />
        </div>
      )}
      {/* 접혀 있을 때 화면 왼쪽 끝의 보이지 않는 띠: 마우스를 대면 목록이 나온다 */}
      {collapsed && <div className="side-edge" aria-hidden onMouseEnter={() => hover(true)} onMouseLeave={() => hover(false)} />}
      <Sidebar
        theme={theme}
        onTheme={setTheme}
        onCollapse={() => setCollapsed((v) => !v)}
        collapsed={collapsed}
        peek={collapsed && peek}
        onHover={(inside) => collapsed && hover(inside)}
        state={state}
        chats={chats}
        view={view}
        split={split}
        onNew={() => {
          setView({ type: 'new' });
          setFocus('main');
        }}
        onChat={openChat}
        onChatSide={openSide}
        onFlow={(id) => setView({ type: 'flow', id })}
        usage={usage}
        onUsage={() => setView({ type: 'usage' })}
        onFlowRemoved={(id) => {
          if (view.type === 'flow' && view.id === id) setView({ type: 'new' });
        }}
        onChatRemoved={(id) => {
          if (split === id) closePane('split');
          else if (view.type === 'chat' && view.id === id) {
            if (split) closePane('main');
            else setView({ type: 'new' });
          }
        }}
        onSession={async (s) => {
          try {
            const r = await api.openSession(s.tool, s.id);
            await openChat(r.id);
          } catch (e) {
            notify((e as Error).message);
          }
        }}
        notify={notify}
      />
      <main className="main" ref={mainRef}>
        {/* 접혀 있을 때 왼쪽 위에 남는 버튼: 펼치기 · 새 채팅 */}
        {collapsed && (
          <div className="side-float">
            <button
              className="icon-btn"
              title="사이드바 펼치기 (⌘B)"
              aria-label="사이드바 펼치기"
              onClick={() => setCollapsed(false)}
              onMouseEnter={() => hover(true)}
              onMouseLeave={() => hover(false)}
            >
              <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
            <path d="M6 2.75v10.5" />
          </svg>
            </button>
            <button className="icon-btn" title="새 채팅" aria-label="새 채팅" onClick={() => { setView({ type: 'new' }); setFocus('main'); }}>
              <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
                <path d="M8 3v10M3 8h10" />
              </svg>
            </button>
          </div>
        )}
        {!connected && <div className="banner warn">서버와 연결이 끊겼어요. 다시 연결하는 중…</div>}
        {split ? (
          <div className="split-panes" style={{ gridTemplateColumns: `minmax(320px, ${ratio}fr) 9px minmax(320px, ${1 - ratio}fr)` }}>
            <section className={`pane ${focus === 'main' ? 'focused' : ''}`} onPointerDownCapture={() => setFocus('main')} onFocusCapture={() => setFocus('main')}>
              {leftContent}
            </section>
            <div className="split-divider" role="separator" aria-orientation="vertical" aria-label="창 너비 조절" title="끌어서 너비 바꾸기 · 두 번 눌러 반반으로" onPointerDown={startSplitDrag} onDoubleClick={() => setRatio(0.5)} />
            <section className={`pane ${focus === 'split' ? 'focused' : ''}`} onPointerDownCapture={() => setFocus('split')} onFocusCapture={() => setFocus('split')}>
              {cache[split] ? chatView('split', split) : <div className="empty">불러오는 중…</div>}
            </section>
          </div>
        ) : (
          leftContent
        )}
      </main>
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
