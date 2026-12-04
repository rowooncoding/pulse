import { isValidElement, memo, useEffect, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CodeBlock } from './CodeBlock';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AGENT_LABEL, api, fmtBytes, imageUrl, type ChatItem, type Part } from './api';
import { AgentIcon } from './AgentIcon';

/** claude-haiku-5-5 → Haiku 5.5, gpt-6.2-sol → GPT-6.2-Sol */
function prettyModel(m: string): string {
  const c = m.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?/);
  if (c) return `${c[1][0].toUpperCase()}${c[1].slice(1)} ${c[2]}${c[3] ? `.${c[3]}` : ''}`;
  if (/^[a-z]+$/.test(m)) return m[0].toUpperCase() + m.slice(1);
  return m.replace(/^gpt/, 'GPT').replace(/-([a-z])/g, (_, x: string) => `-${x.toUpperCase()}`);
}

const fmtTime = (ms: number) => new Date(ms).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });

/** 도구 사용이 이어지면 한 줄로 묶어 접어 둔다 */
function group(parts: Part[]): ({ type: 'text'; text: string } | { type: 'tools'; labels: string[] })[] {
  const out: ({ type: 'text'; text: string } | { type: 'tools'; labels: string[] })[] = [];
  for (const p of parts) {
    if (p.type === 'tool') {
      const last = out[out.length - 1];
      if (last?.type === 'tools') last.labels.push(p.label);
      else out.push({ type: 'tools', labels: [p.label] });
    } else if (p.text.trim()) out.push({ type: 'text', text: p.text });
  }
  return out;
}

function Tools({ labels, live }: { labels: string[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const shown = open ? labels : labels.slice(-1);
  return (
    <div className={`tools ${open ? 'open' : ''}`}>
      <button className="tools-toggle" onClick={() => setOpen((v) => !v)}>
        {live ? <span className="spin" /> : <span className="tools-ico">⚙︎</span>} 도구 {labels.length}번 사용 {open ? '▴' : '▾'}
      </button>
      {shown.map((l, i) => (
        // 새 도구 줄이 붙을 때마다 다시 등장하도록 전체 목록 기준 번호를 키로 쓴다
        <div key={labels.length - shown.length + i} className="tool-line">
          {l}
        </div>
      ))}
    </div>
  );
}

/** 코드 블록(``` … ```)은 CodeBlock으로: 머리 줄·복사·문법 강조·마크다운 미리보기 */
function preBlock({ children }: { children?: ReactNode }) {
  const child = (Array.isArray(children) ? children[0] : children) as ReactElement<{ className?: string; children?: ReactNode }> | undefined;
  if (!child || !isValidElement(child)) return <pre>{children}</pre>;
  const lang = /language-(\S+)/.exec(child.props.className ?? '')?.[1] ?? '';
  const code = String(child.props.children ?? '').replace(/\n$/, '');
  return <CodeBlock lang={lang} code={code} renderMarkdown={md} />;
}

function md(text: string): ReactNode {
  return (
    <Markdown
      remarkPlugins={[remarkGfm]}
      components={{
        // 링크는 앱 밖(기본 브라우저)에서 연다
        a: ({ href, children }) => (
          <a href={href} target="_blank" rel="noreferrer">
            {children}
          </a>
        ),
        pre: preBlock,
      }}
    >
      {text}
    </Markdown>
  );
}

type Block = { type: 'text'; text: string } | { type: 'tools'; labels: string[] };

/** 답변과 작업 과정 나누기: 마지막 도구 묶음 뒤의 글 = 답변. 도구가 없으면 전부 답변 */
function splitAnswer(blocks: Block[]): { process: Block[]; answer: Block[] } {
  let lastTools = -1;
  blocks.forEach((b, i) => {
    if (b.type === 'tools') lastTools = i;
  });
  if (lastTools < 0) return { process: [], answer: blocks };
  const after = blocks.slice(lastTools + 1);
  if (after.some((b) => b.type === 'text')) return { process: blocks.slice(0, lastTools + 1), answer: after };
  // 도구 사용 뒤에 글이 없으면(마지막 글이 도구 앞에 있음) 마지막 글을 답변으로
  let lastText = -1;
  blocks.forEach((b, i) => {
    if (b.type === 'text') lastText = i;
  });
  if (lastText < 0) return { process: blocks, answer: [] };
  return { process: blocks.filter((_, i) => i !== lastText), answer: [blocks[lastText]] };
}

/** 접힌 작업 과정: 중간 메모와 도구 사용을 순서대로 */
function Process({ blocks }: { blocks: Block[] }) {
  const [open, setOpen] = useState(false);
  const tools = blocks.reduce((n, b) => n + (b.type === 'tools' ? b.labels.length : 0), 0);
  const notes = blocks.filter((b) => b.type === 'text').length;
  return (
    <div className={`process ${open ? 'open' : ''}`}>
      <button className="process-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className={`chev ${open ? 'open' : ''}`}>▸</span>
        작업 과정
        <span className="process-meta">
          {tools > 0 && `도구 ${tools}번`}
          {tools > 0 && notes > 0 && ' · '}
          {notes > 0 && `중간 메모 ${notes}개`}
        </span>
      </button>
      {open && (
        <div className="process-body">
          {blocks.map((b, i) =>
            b.type === 'tools' ? (
              b.labels.map((l, j) => (
                <div key={`${i}-${j}`} className="tool-line">
                  {l}
                </div>
              ))
            ) : (
              <div key={i} className="process-note md">
                {md(b.text)}
              </div>
            ),
          )}
        </div>
      )}
    </div>
  );
}

export const Message = memo(function Message({ item, order = 0, onOpenChat }: { item: ChatItem; order?: number; onOpenChat?: (id: string) => void }) {
  // 대화를 열 때 아래쪽 항목부터 차례로(40ms 간격) 떠오르게 하는 순서
  const style = { '--i': order } as CSSProperties;
  const [showPrompt, setShowPrompt] = useState(false);

  if (item.kind === 'notice')
    return (
      <div className="notice enter" style={style}>
        {item.text}
      </div>
    );

  if (item.kind === 'child') {
    const st = item.status ?? 'running';
    return (
      <div className={`child-card enter ${item.agent} ${st}`} style={style}>
        <div className="child-top">
          <span className="child-ico">⑂</span>
          <span className="child-label">하위 대화</span>
          <b className="child-title">{item.childTitle}</b>
          <AgentIcon agent={item.agent ?? 'claude'} size="sm" live={st === 'running'} />
          <span className={`child-state ${st}`}>{st === 'running' ? '진행 중' : st === 'done' ? '완료' : st === 'error' ? '오류' : '멈춤'}</span>
          <span className="grow" />
          {item.childId && (
            <button className="btn ghost" onClick={() => onOpenChat?.(item.childId!)}>
              열기 →
            </button>
          )}
        </div>
        {item.text && <div className="child-text">{st === 'running' ? `맡긴 일: ${item.text}` : item.text}</div>}
      </div>
    );
  }

  if (item.kind === 'handoff') {
    return (
      <div className={`handoff-line enter from-${item.from} to-${item.to}`} style={style}>
        <span className="rule left" />
        <button className="handoff-pill" onClick={() => setShowPrompt((v) => !v)} title="넘긴 지시문 보기">
          <AgentIcon agent={item.from!} size="sm" /> <span className={item.from}>{AGENT_LABEL[item.from!]}</span> → <AgentIcon agent={item.to!} size="sm" />{' '}
          <span className={item.to}>{AGENT_LABEL[item.to!]}</span>
          <em>{item.mode === 'review' ? '리뷰 요청' : '이어서 작업'}</em>
          {item.note && <span className="note">“{item.note}”</span>}
        </button>
        <span className="rule right" />
        {showPrompt && <pre className="handoff-prompt">{item.prompt}</pre>}
      </div>
    );
  }

  if (item.kind === 'user') {
    return (
      <div className="msg user enter" style={style}>
        <div className="bubble">
          <div className={`to ${item.agent ?? 'claude'}`}>
            → {AGENT_LABEL[item.agent ?? 'claude']}에게
            {item.steer && (
              <span className="steer-tag" title="답변 도중에 보내서 그 답변에 바로 반영했어요">
                답변 중 보냄
              </span>
            )}
          </div>
          {item.images && item.images.length > 0 && <UserImages ids={item.images} />}
          {item.files && item.files.length > 0 && (
            <div className="user-files">
              {item.files.map((f) => (
                <button key={f.id} className="user-file" title={`${f.path}\n눌러서 Finder에서 보기`} onClick={() => void api.reveal(f.path).catch(() => {})}>
                  <span className="uf-ico" aria-hidden>
                    📄
                  </span>
                  <span className="uf-name">{f.name}</span>
                  <span className="uf-size">{fmtBytes(f.size)}</span>
                </button>
              ))}
            </div>
          )}
          {item.folders && item.folders.length > 0 && (
            <div className="user-files">
              {item.folders.map((f) => (
                <button key={f.path} className="user-file folder" title={`${f.path}\n연결한 폴더(복사본 아님) · 눌러서 Finder에서 열기`} onClick={() => void api.reveal(f.path).catch(() => {})}>
                  <span className="uf-ico" aria-hidden>
                    📁
                  </span>
                  <span className="uf-name">{f.name}</span>
                  <span className="uf-size">폴더 연결</span>
                </button>
              ))}
            </div>
          )}
          {item.text && <div className="user-text">{item.text}</div>}
        </div>
      </div>
    );
  }

  const live = item.status === 'running';
  const blocks = group(item.parts ?? []);
  // 끝난 답변: 마지막 도구 사용 뒤의 글만 "답변"으로 남기고, 그 앞의 중간 메모·도구 사용은 "작업 과정"으로 접는다
  const { process, answer } = live ? { process: [], answer: blocks } : splitAnswer(blocks);
  return (
    <div className={`msg agent enter ${item.agent} ${live ? 'live' : ''}`} style={style}>
      <div className="who">
        <AgentIcon agent={item.agent ?? 'claude'} live={live} />
        <b>{AGENT_LABEL[item.agent ?? 'claude']}</b>
        <span className="time">{fmtTime(item.at)}</span>
        {item.imported && <span className="tag">이전 기록</span>}
      </div>
      <div className="body">
        {process.length > 0 && <Process blocks={process} />}
        {answer.map((b, i) =>
          b.type === 'tools' ? (
            <Tools key={i} labels={b.labels} live={live && i === answer.length - 1} />
          ) : (
            <div key={i} className="md">
              {md(b.text)}
            </div>
          ),
        )}
        {live && blocks.length === 0 && (
          <div className="thinking" role="status">
            <span className="shimmer-text">생각하는 중</span>
            <span className="dots" aria-hidden>
              <i />
              <i />
              <i />
            </span>
          </div>
        )}
        {live && blocks.length > 0 && blocks[blocks.length - 1].type === 'text' && <span className="caret" />}
        {item.status === 'error' && <div className="err">⚠︎ {item.error ?? '오류가 났어요'}</div>}
        {item.status === 'stopped' && <div className="stopped">멈췄어요</div>}
        {!live && item.endedAt && !item.imported && (
          <div className="meta">
            {item.model && <span className="meta-model">{prettyModel(item.model)} · </span>}
            {Math.max(1, Math.round((item.endedAt - item.at) / 1000))}초
            {item.costUsd ? ` · $${item.costUsd.toFixed(2)}` : ''}
          </div>
        )}
      </div>
    </div>
  );
});

/** 보낸 사진: 작게 보여 주고, 누르면 크게(바깥을 누르거나 Esc로 닫기) */
function UserImages(p: { ids: string[] }) {
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  return (
    <>
      <div className="user-imgs">
        {p.ids.map((id) => (
          <button key={id} className="user-img" onClick={() => setOpen(id)} title="크게 보기">
            <img src={imageUrl(id)} alt="보낸 사진" loading="lazy" />
          </button>
        ))}
      </div>
      {open &&
        createPortal(
          <div className="lightbox" role="dialog" aria-label="사진 크게 보기" onClick={() => setOpen(null)}>
            <img src={imageUrl(open)} alt="보낸 사진" />
          </div>,
          document.body,
        )}
    </>
  );
}
