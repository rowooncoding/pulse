import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AGENT_LABEL, api, type AgentName, type Chat } from './api';
import { Message } from './Message';

/**
 * 사이드 채팅: 본 대화를 갈라(fork) 따로 묻는 작은 대화.
 * 본 대화의 맥락은 알지만, 여기서 나눈 말은 본 대화에 남지 않는다. 읽기 전용으로 답하고,
 * 본 대화가 답변 중이어도 물어볼 수 있다.
 */
export function SideChat(p: {
  parentId: string;
  /** 지금 사이드 채팅(아직 없으면 undefined) */
  chat?: Chat;
  defaultAgent: AgentName;
  model?: (a: AgentName) => string | undefined;
  onCreated: (id: string) => void;
  onReset: () => void;
  notify: (m: string) => void;
  head: ReactNode;
  onClose: () => void;
}) {
  const [agent, setAgent] = useState<AgentName>(p.chat?.agent ?? p.defaultAgent);
  useEffect(() => {
    if (p.chat) setAgent(p.chat.agent);
  }, [p.chat?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const items = (p.chat?.items ?? []).filter((i) => i.kind === 'user' || i.kind === 'agent');
  const running = items.some((i) => i.kind === 'agent' && i.status === 'running');

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);
  useEffect(() => {
    ref.current?.focus();
  }, []);

  const send = async () => {
    const t = text.trim();
    if (!t || sending) return;
    setSending(true);
    try {
      // 에이전트를 바꾸면 그 에이전트로 새로 갈라 시작한다
      const fresh = Boolean(p.chat && p.chat.agent !== agent);
      const r = await api.side(p.parentId, { agent, text: t, model: p.model?.(agent), fresh });
      if (r.id !== p.chat?.id) p.onCreated(r.id);
      setText('');
      stick.current = true;
    } catch (e) {
      p.notify((e as Error).message);
    } finally {
      setSending(false);
      ref.current?.focus();
    }
  };

  return (
    <aside className="sp side-chat" aria-label="사이드 채팅">
      <div className="sp-head">
        {p.head}
        <span className="grow" />
        {p.chat && (
          <button
            className="sp-link"
            title="지금까지 나눈 사이드 채팅을 지우고, 본 대화의 지금 시점에서 새로 갈라 시작해요"
            onClick={async () => {
              try {
                await api.sideReset(p.parentId);
                p.onReset();
              } catch (e) {
                p.notify((e as Error).message);
              }
            }}
          >
            새로 시작
          </button>
        )}
        <button className="icon-btn" title="패널 닫기" aria-label="패널 닫기" onClick={p.onClose}>
          ✕
        </button>
      </div>

      <div
        className="sc-messages"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        {items.length === 0 ? (
          <div className="sc-empty">
            <div className="sc-empty-ico" aria-hidden>
              💬
            </div>
            <b>본 대화는 그대로 두고 따로 물어보세요</b>
            <p>지금까지의 대화 내용을 알고 답해요. 여기서 나눈 말은 본 대화에 남지 않고, 파일은 고치지 않아요(읽기 전용).</p>
            <p className="sc-eg">예: “지금 고치는 함수가 어디서 쓰이는지 알려 줘”, “방금 말한 낙관적 업데이트가 뭐야?”</p>
          </div>
        ) : (
          items.map((it) => <Message key={it.id} item={it} />)
        )}
      </div>

      <div className="sc-input">
        <textarea
          ref={ref}
          rows={1}
          value={text}
          placeholder={running ? '답변 중이에요 — Enter로 바로 이어 묻기' : `${AGENT_LABEL[agent]}에게 따로 물어보기 — Enter 보내기`}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="sc-bar">
          <div className={`seg mini ${agent}`} role="radiogroup" aria-label="사이드 채팅 에이전트">
            <span className="seg-thumb" aria-hidden />
            {(['claude', 'codex'] as AgentName[]).map((a) => (
              <button key={a} role="radio" aria-checked={agent === a} className={`seg-btn ${a} ${agent === a ? 'on' : ''}`} onClick={() => setAgent(a)}>
                {a === 'claude' ? 'Claude' : 'Codex'}
              </button>
            ))}
          </div>
          <span className="sc-note">읽기 전용</span>
          <span className="grow" />
          {running && p.chat && (
            <button className="btn stop icon" title="답변 멈추기" onClick={() => api.stop(p.chat!.id).catch((e) => p.notify(e.message))}>
              ■
            </button>
          )}
          <button className={`btn send ${agent}`} disabled={!text.trim() || sending} onClick={() => void send()}>
            물어보기 <kbd>↵</kbd>
          </button>
        </div>
      </div>
    </aside>
  );
}
