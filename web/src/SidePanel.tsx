import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, type GitStatus } from './api';
import { copyText } from './CodeBlock';
import { parseDiff } from './diffParse';
import { DiffBar, DiffView } from './DiffView';

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return '방금';
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}

const home = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');

const BranchIcon = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
    <circle cx="4" cy="3.5" r="1.6" />
    <circle cx="4" cy="12.5" r="1.6" />
    <circle cx="12" cy="6" r="1.6" />
    <path d="M4 5.1v5.8M12 7.6c0 2.4-3 2.6-6.6 4" />
  </svg>
);

/**
 * 대화 오른쪽 작업 패널: 지금 브랜치·시작점·원격과의 차이·커밋, 그리고 바뀐 코드.
 * 열려 있는 동안 답변 중이면 4초마다, 끝나면 한 번, 창으로 돌아오면 한 번 새로 읽는다.
 */
export function SidePanel({ chatId, running, onClose, notify, head }: { chatId: string; running: boolean; onClose: () => void; notify: (m: string) => void; head?: ReactNode }) {
  const [st, setSt] = useState<GitStatus>();
  const [err, setErr] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [at, setAt] = useState(0);
  const busy = useRef(false);
  const [, tick] = useState(0);

  const load = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    try {
      setSt(await api.gitStatus(chatId));
      setErr(undefined);
      setAt(Date.now());
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, [chatId]);

  // 처음·답변이 끝났을 때
  useEffect(() => {
    void load();
  }, [load, running]);
  // 답변 중에는 4초마다
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void load(), 4000);
    return () => clearInterval(t);
  }, [running, load]);
  // 창으로 돌아오면(다른 곳에서 커밋했을 수 있다)
  useEffect(() => {
    const f = () => void load();
    window.addEventListener('focus', f);
    return () => window.removeEventListener('focus', f);
  }, [load]);
  // "n분 전" 글자 갱신
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  const files = useMemo(() => parseDiff(st?.diff ?? ''), [st?.diff]);
  const dirty = useMemo(() => new Set(st?.dirty ?? []), [st?.dirty]);
  const add = files.reduce((n, f) => n + f.add, 0);
  const del = files.reduce((n, f) => n + f.del, 0);

  // 펼친 파일: 처음엔 작은 변경이면 모두, 크면 접어 둔다. 새로 생긴 파일은 그 규칙을 따른다
  const [open, setOpen] = useState<Set<string>>(new Set());
  const seen = useRef<Set<string>>(new Set());
  useEffect(() => {
    const total = files.reduce((n, f) => n + f.lineCount, 0);
    const fresh = files.filter((f) => !seen.current.has(f.path));
    if (!fresh.length) return;
    fresh.forEach((f) => seen.current.add(f.path));
    if (total <= 600) setOpen((s) => new Set([...s, ...fresh.filter((f) => f.lineCount <= 300).map((f) => f.path)]));
  }, [files]);
  const toggle = (p: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(p)) n.delete(p);
      else n.add(p);
      return n;
    });
  const [commitsOpen, setCommitsOpen] = useState(true);

  return (
    <aside className="sp" aria-label="작업 상태">
      <div className="sp-head">
        {head ?? <b>작업 상태</b>}
        <span className="sp-at">{at ? `${ago(at)} 확인` : ''}</span>
        <span className="grow" />
        <button className={`icon-btn ${loading ? 'spinning' : ''}`} title="새로 읽기" aria-label="새로 읽기" onClick={() => void load()}>
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
            <path d="M13.5 2.5v3h-3" />
          </svg>
        </button>
        <button className="icon-btn" title="패널 닫기" aria-label="패널 닫기" onClick={onClose}>
          ✕
        </button>
      </div>

      <div className="sp-body">
        {err && <div className="sp-empty err">{err}</div>}
        {!st && !err && <div className="sp-empty">불러오는 중…</div>}
        {st && !st.repo && (
          <div className="sp-empty">
            git 저장소가 아니라 브랜치·변경 내용을 보여 줄 수 없어요.
            <button className="sp-path" onClick={() => api.reveal(st.cwd).catch((e) => notify(e.message))}>
              📁 {home(st.cwd)}
            </button>
          </div>
        )}

        {st?.repo && (
          <>
            {/* 브랜치 카드 */}
            <section className="sp-card branch">
              <div className="sp-branch">
                <BranchIcon />
                <b>{st.branch ?? '브랜치 없음(분리된 HEAD)'}</b>
                {st.branch && (
                  <button
                    className="sp-copy"
                    title="브랜치 이름 복사"
                    onClick={async () => {
                      if (await copyText(st.branch!)) notify('브랜치 이름을 복사했어요');
                    }}
                  >
                    복사
                  </button>
                )}
              </div>
              <div className="sp-chips">
                <span className={`sp-chip ${st.base?.kind === 'start' ? 'wt' : ''}`}>{st.base?.kind === 'start' ? '이 대화 전용 워크트리' : '원래 폴더에서 작업'}</span>
                {st.upstream ? (
                  st.upstream.ahead || st.upstream.behind ? (
                    <>
                      {st.upstream.ahead > 0 && <span className="sp-chip up" title={`${st.upstream.name}에 아직 올리지 않은 커밋`}>↑ 올릴 커밋 {st.upstream.ahead}</span>}
                      {st.upstream.behind > 0 && <span className="sp-chip down" title={`${st.upstream.name}에만 있는 커밋`}>↓ 받을 커밋 {st.upstream.behind}</span>}
                    </>
                  ) : (
                    <span className="sp-chip ok">원격과 같아요</span>
                  )
                ) : (
                  st.branch && <span className="sp-chip muted" title="git push -u origin <브랜치>로 올릴 수 있어요">아직 원격에 없음</span>
                )}
              </div>
              <dl className="sp-facts">
                {st.base?.kind === 'start' && (
                  <>
                    <dt>시작점</dt>
                    <dd>
                      <code>{st.base.sha.slice(0, 7)}</code>
                      {st.base.from && <> · {st.base.from}</>}
                    </dd>
                  </>
                )}
                {st.head && (
                  <>
                    <dt>마지막 커밋</dt>
                    <dd>
                      <code>{st.head.sha}</code> {st.head.subject} <span className="sp-time">· {ago(st.head.at)}</span>
                    </dd>
                  </>
                )}
                <dt>폴더</dt>
                <dd>
                  <button className="sp-path" onClick={() => api.reveal(st.cwd).catch((e) => notify(e.message))} title="Finder에서 열기">
                    {home(st.cwd)}
                  </button>
                </dd>
              </dl>
            </section>

            {/* 한눈에 보기 */}
            <section className="sp-stats">
              <div>
                <b>{files.length}</b>
                <span>바뀐 파일</span>
              </div>
              <div>
                <b className="a">+{add}</b>
                <b className="d">−{del}</b>
                <DiffBar add={add} del={del} />
              </div>
              <div className={st.dirty.length ? 'warn' : ''}>
                <b>{st.dirty.length}</b>
                <span>커밋 안 한 파일</span>
              </div>
            </section>

            {/* 커밋 */}
            {st.base?.kind === 'start' && (
              <section className="sp-sec">
                <button className="sp-sec-head" onClick={() => setCommitsOpen((v) => !v)} aria-expanded={commitsOpen}>
                  <span className={`chev ${commitsOpen ? 'open' : ''}`}>▸</span>
                  커밋 <span className="sp-count">{st.commits.length}</span>
                </button>
                {commitsOpen &&
                  (st.commits.length ? (
                    <ol className="sp-commits">
                      {st.commits.map((c) => (
                        <li key={c.sha}>
                          <code>{c.sha}</code>
                          <span className="sp-subj">{c.subject}</span>
                          <span className="sp-time">{ago(c.at)}</span>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <div className="sp-none">아직 커밋이 없어요. 바뀐 내용은 아래에서 볼 수 있어요.</div>
                  ))}
              </section>
            )}

            {/* 바뀐 파일 */}
            <section className="sp-sec">
              <div className="sp-sec-head static">
                바뀐 파일 <span className="sp-count">{files.length}</span>
                <span className="sp-sub">{st.base?.kind === 'start' ? '시작점 대비(커밋 + 커밋 안 한 것)' : '마지막 커밋 대비'}</span>
                <span className="grow" />
                {files.length > 0 && (
                  <button className="sp-link" onClick={() => setOpen(open.size ? new Set() : new Set(files.map((f) => f.path)))}>
                    {open.size ? '모두 접기' : '모두 펼치기'}
                  </button>
                )}
              </div>
              {files.length ? <DiffView files={files} dirty={dirty} open={open} onToggle={toggle} /> : <div className="sp-none">바뀐 내용이 없어요.</div>}
              {st.truncated && <div className="sp-none">변경이 너무 커서 일부만 보여 줘요.</div>}
            </section>
          </>
        )}
      </div>
    </aside>
  );
}
