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

export function App() {
  const [state, setState] = useState<State>(EMPTY);
  const [chats, setChats] = useState<ChatMeta[]>([]);
  const [view, setView] = useState<View>({ type: 'new' });
  const [cache, setCache] = useState<Record<string, Chat>>({});
  const [connected, setConnected] = useState(true);
  const [toast, setToast] = useState<string>();
  const [models, setModels] = useState<ModelOptions>();
  const [theme, setTheme] = useState<ThemeId>(loadTheme);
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

  // 대화를 열면 전체 기록을 받아 둔다(이후로는 실시간 이벤트로 갱신)
  const openChat = useCallback(
    async (id: string) => {
      setView({ type: 'chat', id });
      try {
        const c = await api.chat(id);
        setCache((prev) => ({ ...prev, [id]: c }));
      } catch (e) {
        notify(String((e as Error).message));
      }
    },
    [notify],
  );

  // 앱(Swift)이 알림을 눌렀을 때 대화를 열 수 있게 열어 둔다
  useEffect(() => {
    (window as unknown as { aiStatusOpen?: (id: string) => void }).aiStatusOpen = (id) => void openChat(id);
  }, [openChat]);

  // 대화 목록이 바뀌면(제목·에이전트 세션 등) 열려 있는 대화 정보를 맞춘다
  const meta = useMemo(() => Object.fromEntries(chats.map((c) => [c.id, c])), [chats]);

  return (
    <div className="app">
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
      <Sidebar
        theme={theme}
        onTheme={setTheme}
        state={state}
        chats={chats}
        view={view}
        onNew={() => setView({ type: 'new' })}
        onChat={openChat}
        onFlow={(id) => setView({ type: 'flow', id })}
        usage={usage}
        onUsage={() => setView({ type: 'usage' })}
        onFlowRemoved={(id) => {
          if (view.type === 'flow' && view.id === id) setView({ type: 'new' });
        }}
        onChatRemoved={(id) => {
          if (view.type === 'chat' && view.id === id) setView({ type: 'new' });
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
      <main className="main">
        {!connected && <div className="banner warn">서버와 연결이 끊겼어요. 다시 연결하는 중…</div>}
        {view.type === 'new' && <NewChat models={models} repos={state.repos} onCreated={openChat} onFlowStarted={() => notify('자동 교차 리뷰를 시작했어요. 왼쪽 오케스트레이션에서 볼 수 있어요.')} notify={notify} />}
        {view.type === 'chat' && cache[view.id] && (
          <ChatView
            key={view.id}
            chat={cache[view.id]}
            meta={meta[view.id]}
            state={state}
            notify={notify}
            onDeleted={() => setView({ type: 'new' })}
            onOpenChat={openChat}
            models={models}
            parentTitle={cache[view.id].parentId ? meta[cache[view.id].parentId!]?.title : undefined}
          />
        )}
        {view.type === 'chat' && !cache[view.id] && <div className="empty">불러오는 중…</div>}
        {view.type === 'usage' && <UsageView notify={notify} />}
        {view.type === 'flow' && <FlowView flow={state.flows.find((f) => f.id === view.id)} notify={notify} onRemoved={() => setView({ type: 'new' })} />}
      </main>
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
