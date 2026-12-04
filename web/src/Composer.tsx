import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AGENT_LABEL, PERM_HELP, PERM_LABEL, api, fmtBytes, imageUrl, inApp, native, uploadFile, uploadImage, type AgentName, type Imported, type ModelOptions, type Permission, type QueuedMsg, type SkillInfo } from './api';
import { Dropdown, Icons, Switch, type Option } from './Dropdown';

const SOURCE_LABEL: Record<SkillInfo['source'], string> = { user: '내 스킬', project: '이 저장소', plugin: '플러그인', system: '기본' };

const PERM_OPTIONS: Option<Permission>[] = [
  { value: 'read', label: PERM_LABEL.read, hint: PERM_HELP.read, icon: Icons.eye, tone: 'read' },
  { value: 'edit', label: PERM_LABEL.edit, hint: PERM_HELP.edit, icon: Icons.pencil, tone: 'edit' },
  { value: 'full', label: PERM_LABEL.full, hint: PERM_HELP.full, icon: Icons.bolt, tone: 'full' },
];

/** 넣은 사진·파일(보내기 전에 미리 올려 둔다)·연결한 폴더. 사진은 미리보기 주소(url), 파일은 이름·크기, 폴더는 경로(path) */
type Img = { key: string; kind: 'image' | 'file' | 'folder'; url?: string; name: string; size: number; id?: string; path?: string; status: 'uploading' | 'ready' };

/** 입력칸: [Claude Code | Codex] [권한] + 여러 줄 입력 + 보내기/멈추기 */
export function Composer(p: {
  agent: AgentName;
  onAgent: (a: AgentName) => void;
  permission: Permission;
  onPermission: (x: Permission) => void;
  /** now: Enter(답변 중이면 지금 답변에 끼워 넣기) · queue: ⌘Enter(답변이 끝나면 보내기). images: 함께 보낼 사진 아이디 */
  onSend: (text: string, mode: 'now' | 'queue', images: string[], files: string[], folders: string[]) => Promise<void> | void;
  running?: boolean;
  /** 답변이 끝나면 보낼 말 목록과 빼기·바로 보내기 */
  queue?: QueuedMsg[];
  onUnqueue?: (id: string, send: boolean) => void;
  /** 대기열이 자동으로 나가지 않고 멈춰 있는 이유(답변을 멈춤·오류 등) */
  queuePaused?: string;
  onStop?: () => void;
  disabledReason?: string;
  placeholder?: string;
  extra?: ReactNode;
  autoFocus?: boolean;
  /** 스킬 목록을 찾을 작업 폴더 */
  cwd?: string;
  /** 고른 에이전트의 모델(빈 값 = 기본)과 고를 수 있는 목록 */
  model?: string;
  onModel?: (m: string) => void;
  modelOptions?: ModelOptions;
  /** Claude 실행에 Chrome 제어를 켤지 */
  chrome?: boolean;
  onChrome?: (v: boolean) => void;
  /** Codex 메시지를 Codex 앱으로 보낼지 */
  viaApp?: boolean;
  onViaApp?: (v: boolean) => void;
}) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  // ── 사진·파일: 붙여넣기(⌘V)·끌어다 놓기·버튼으로 넣고, 보내기 전에 미리 올려 둔다 ──
  const [imgs, setImgs] = useState<Img[]>([]);
  const [dragging, setDragging] = useState(false);
  const [imgError, setImgError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const addFiles = (files: File[]) => {
    if (!files.length) return;
    setImgError('');
    for (const f of files.slice(0, 10)) {
      const key = Math.random().toString(36).slice(2);
      // 에이전트가 사진으로 볼 수 있는 형식만 사진으로, 나머지(PDF·문서·코드·다른 사진 형식)는 파일로 보낸다
      if (/^image\/(png|jpeg|gif|webp)$/.test(f.type)) {
        const url = URL.createObjectURL(f);
        setImgs((cur) => [...cur, { key, kind: 'image', url, name: f.name, size: f.size, status: 'uploading' }]);
        uploadImage(f)
          .then((id) => setImgs((cur) => cur.map((x) => (x.key === key ? { ...x, id, status: 'ready' } : x))))
          .catch((e) => {
            setImgs((cur) => cur.filter((x) => x.key !== key));
            setImgError((e as Error).message);
          });
      } else {
        setImgs((cur) => [...cur, { key, kind: 'file', name: f.name, size: f.size, status: 'uploading' }]);
        uploadFile(f)
          .then((r) => setImgs((cur) => cur.map((x) => (x.key === key ? { ...x, id: r.id, name: r.name, status: 'ready' } : x))))
          .catch((e) => {
            setImgs((cur) => cur.filter((x) => x.key !== key));
            setImgError(`${f.name}: ${(e as Error).message}`);
          });
      }
    }
  };
  // 앱(Pulse)에서 진짜 경로로 넣기: 폴더는 연결하고, 사진·파일은 서버가 그 자리에서 복사해 둔다
  const addPaths = (paths: string[]) => {
    if (!paths.length) return;
    setImgError('');
    const key = Math.random().toString(36).slice(2);
    setImgs((cur) => [...cur, { key, kind: 'file', name: `${paths.length}개 넣는 중`, size: 0, status: 'uploading' }]);
    api
      .importPaths(paths)
      .then((items: Imported[]) =>
        setImgs((cur) => {
          const have = new Set(cur.filter((x) => x.kind === 'folder').map((x) => x.path));
          const add: Img[] = items
            .filter((x) => x.kind !== 'folder' || !have.has(x.path))
            .map((x) => {
              const k = Math.random().toString(36).slice(2);
              if (x.kind === 'folder') return { key: k, kind: 'folder', name: x.name, size: 0, path: x.path, status: 'ready' };
              if (x.kind === 'image') return { key: k, kind: 'image', url: imageUrl(x.id), id: x.id, name: x.name, size: x.size, status: 'ready' };
              return { key: k, kind: 'file', id: x.id, name: x.name, size: x.size, status: 'ready' };
            });
          return cur.flatMap((x) => (x.key === key ? add : [x]));
        }),
      )
      .catch((e) => {
        setImgs((cur) => cur.filter((x) => x.key !== key));
        setImgError((e as Error).message);
      });
  };
  const pickInApp = async () => {
    try {
      addPaths(await native.pick({ folders: true, files: true, multiple: true, prompt: '넣기', message: '폴더는 복사하지 않고 연결해요. 사진·파일은 함께 보내요.' }));
    } catch (e) {
      setImgError((e as Error).message);
    }
  };
  const removeImg = (key: string) =>
    setImgs((cur) => {
      const x = cur.find((i) => i.key === key);
      if (x?.url?.startsWith('blob:')) URL.revokeObjectURL(x.url);
      return cur.filter((i) => i.key !== key);
    });
  const uploading = imgs.some((i) => i.status === 'uploading');
  const readyIds = imgs.filter((i) => i.id && i.kind === 'image').map((i) => i.id!);
  const readyFiles = imgs.filter((i) => i.id && i.kind === 'file').map((i) => i.id!);
  const readyFolders = imgs.filter((i) => i.kind === 'folder' && i.path).map((i) => i.path!);
  const appBlocked = p.agent === 'codex' && Boolean(p.viaApp) && imgs.some((i) => i.kind === 'image');

  // ── "/" 스킬 자동완성: 첫 단어가 "/…" 또는 "$…"이면 고른 에이전트의 스킬을 보여 준다 ──
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (!p.cwd) return;
    let alive = true;
    api.skills(p.agent, p.cwd).then((s) => alive && setSkills(s)).catch(() => alive && setSkills([]));
    return () => {
      alive = false;
    };
  }, [p.agent, p.cwd]);
  const trigger = text.match(/^[/$]([\w:.-]*)$/);
  const query = trigger ? trigger[1].toLowerCase() : null;
  const matches = useMemo(() => {
    if (query === null) return [];
    const scored = skills
      .map((s) => {
        const n = s.name.toLowerCase();
        const short = n.split(':').pop()!;
        const score = n.startsWith(query) || short.startsWith(query) ? 0 : n.includes(query) ? 1 : (s.description ?? '').toLowerCase().includes(query) ? 2 : 9;
        return { s, score };
      })
      .filter((x) => x.score < 9)
      .sort((a, b) => a.score - b.score || a.s.name.localeCompare(b.s.name));
    return scored.map((x) => x.s).slice(0, 60);
  }, [skills, query]);
  const menuOpen = query !== null && !dismissed && matches.length > 0;
  useEffect(() => {
    setActive(0);
    if (query === null) setDismissed(false);
  }, [query]);
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    listRef.current?.querySelector('.sk-opt.active')?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  // Claude는 "/이름", Codex는 "$이름"으로 부른다
  const insertSkill = (s: SkillInfo) => {
    setText(`${p.agent === 'codex' ? '$' : '/'}${s.name} `);
    setDismissed(true);
    requestAnimationFrame(() => ref.current?.focus());
  };

  // 내용에 맞춰 높이를 늘린다(최대 약 10줄)
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);

  useEffect(() => {
    if (p.autoFocus) ref.current?.focus();
  }, [p.autoFocus]);

  const blocked = Boolean(p.disabledReason) || sending || uploading || appBlocked;
  const hasContent = Boolean(text.trim()) || readyIds.length > 0 || readyFiles.length > 0 || readyFolders.length > 0;
  const send = async (mode: 'now' | 'queue' = 'now') => {
    const t = text.trim();
    if (!hasContent || blocked) return;
    setSending(true);
    // 먼저 비운다: 보내는 동안 새로 쓴 글이 응답 뒤에 지워지지 않게
    const sentImgs = imgs;
    setText('');
    setImgs([]);
    try {
      await p.onSend(t, mode, readyIds, readyFiles, readyFolders);
      sentImgs.forEach((i) => i.url?.startsWith('blob:') && URL.revokeObjectURL(i.url));
    } catch {
      // 실패하면 보낸 글·사진을 되돌려 놓는다(그 사이 새로 쓴 글이 있으면 그 앞에)(알림은 보내는 쪽에서 띄운다)
      setText((cur) => (cur.trim() ? `${t}\n${cur}` : t));
      setImgs((cur) => [...sentImgs, ...cur]);
    } finally {
      setSending(false);
      ref.current?.focus();
    }
  };

  return (
    <div
      className={`composer ${p.agent} ${p.running ? 'running' : ''} ${dragging ? 'dragging' : ''}`}
      onDragOver={(e) => {
        if (p.disabledReason || ![...e.dataTransfer.types].includes('Files')) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={(e) => {
        if (p.disabledReason || ![...e.dataTransfer.types].includes('Files')) return;
        e.preventDefault();
        setDragging(false);
        const dropped = [...e.dataTransfer.files];
        // 폴더인지는 놓는 순간에만 알 수 있다(브라우저에서는 폴더를 읽을 수 없다)
        const hasFolder = [...e.dataTransfer.items].some((it) => it.webkitGetAsEntry?.()?.isDirectory);
        if (inApp) {
          // 앱에서는 Finder에서 놓은 항목의 진짜 경로를 앱에 물어본다(웹 페이지에서 끌어온 사진처럼 경로가 없으면 그대로 올린다)
          native
            .dropped()
            .then((paths) => (paths.length ? addPaths(paths) : addFiles(dropped)))
            .catch(() => addFiles(dropped));
          return;
        }
        if (hasFolder) setImgError('폴더 연결은 Pulse 앱 창에서만 돼요(브라우저는 폴더 경로를 알 수 없어요). 파일은 그대로 넣었어요.');
        addFiles(dropped.filter((_, i) => !e.dataTransfer.items[i]?.webkitGetAsEntry?.()?.isDirectory));
      }}
    >
      {dragging && <div className="drop-hint">{inApp ? '여기에 놓으면 사진·파일은 함께 보내고 폴더는 연결해요' : '여기에 놓으면 사진·파일을 함께 보내요'}</div>}
      {p.queue && p.queue.length > 0 && (
        <ul className="queue" aria-label="답변이 끝나면 보낼 말">
          {p.queuePaused && (
            <li className="queue-paused" role="status">
              <span className="queue-paused-ico" aria-hidden>
                ⏸
              </span>
              <span className="queue-text">{p.queuePaused}</span>
              <button className="queue-btn resume" title="맨 앞의 말부터 다시 차례로 보내요" onClick={() => p.onUnqueue?.(p.queue![0].id, true)}>
                이어서 보내기
              </button>
            </li>
          )}
          {p.queue.map((q) => (
            <li key={q.id} className={`queue-item ${q.agent}`}>
              <span className="queue-ico" aria-hidden>
                ⏎
              </span>
              <span className="queue-text" title={q.text}>
                {q.images?.length ? <span className="queue-imgs">🖼 {q.images.length}</span> : null}
                {q.files?.length ? <span className="queue-imgs">📄 {q.files.length}</span> : null}
                {q.folders?.length ? <span className="queue-imgs">📁 {q.folders.length}</span> : null}
                {q.text}
              </span>
              <span className="queue-when">{q.now ? '곧 보냄' : p.running ? '끝나면 보냄' : p.queuePaused ? '멈춤' : '대기 중'}</span>
              <button className="queue-btn" title="기다리지 않고 지금 보내기" onClick={() => p.onUnqueue?.(q.id, true)}>
                지금 보내기
              </button>
              <button className="queue-btn x" title="보내지 않기" aria-label="보내지 않기" onClick={() => p.onUnqueue?.(q.id, false)}>
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
      {menuOpen && (
        <div className="sk-menu" role="presentation">
          <div className="sk-head">
            <span className={`sk-agent ${p.agent}`}>{p.agent === 'codex' ? '</> Codex' : '✳ Claude Code'} 스킬</span>
            <span className="sk-keys">↑↓ 이동 · Enter·Tab 넣기 · Esc 닫기</span>
          </div>
          <ul className="sk-list" role="listbox" aria-label="스킬" ref={listRef}>
            {matches.map((s, i) => (
              <li
                key={s.name}
                role="option"
                aria-selected={i === active}
                className={`sk-opt ${i === active ? 'active' : ''}`}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insertSkill(s)}
              >
                <span className={`sk-name ${p.agent}`}>
                  {p.agent === 'codex' ? '$' : '/'}
                  {s.name}
                </span>
                <span className={`sk-src ${s.source}`}>{SOURCE_LABEL[s.source]}</span>
                {s.description && <span className="sk-desc">{s.description}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {(imgs.length > 0 || imgError) && (
        <div className="att-row">
          {imgs.map((i) =>
            i.kind === 'image' ? (
              <span key={i.key} className={`att ${i.status}`}>
                <img src={i.url} alt="넣은 사진" />
                {i.status === 'uploading' && <span className="att-spin" aria-label="올리는 중" />}
                <button className="att-x" title="빼기" aria-label="사진 빼기" onClick={() => removeImg(i.key)}>
                  ✕
                </button>
              </span>
            ) : i.kind === 'folder' ? (
              <span key={i.key} className="att-file folder ready" title={`${i.path}\n복사하지 않고 원래 폴더를 연결해요`}>
                <span className="att-file-ico" aria-hidden>
                  {Icons.folder}
                </span>
                <span className="att-file-name">{i.name}</span>
                <span className="att-file-size">폴더 연결</span>
                <button className="att-x file" title="빼기" aria-label={`${i.name} 폴더 빼기`} onClick={() => removeImg(i.key)}>
                  ✕
                </button>
              </span>
            ) : (
              <span key={i.key} className={`att-file ${i.status}`} title={i.name}>
                <span className="att-file-ico" aria-hidden>
                  {i.status === 'uploading' ? <span className="att-spin small" /> : fileIcon(i.name)}
                </span>
                <span className="att-file-name">{i.name}</span>
                <span className="att-file-size">{i.status === 'uploading' ? '올리는 중' : fmtBytes(i.size)}</span>
                <button className="att-x file" title="빼기" aria-label={`${i.name} 빼기`} onClick={() => removeImg(i.key)}>
                  ✕
                </button>
              </span>
            ),
          )}
          {appBlocked && <span className="att-note warn">Codex 앱으로 보낼 때는 사진을 넣을 수 없어요. "Codex 앱으로"를 끄거나 사진을 빼 주세요.</span>}
          {imgError && (
            <span className="att-note warn" role="alert">
              {imgError}
            </span>
          )}
        </div>
      )}
      <textarea
        ref={ref}
        onPaste={(e) => {
          const files = [...e.clipboardData.files];
          if (!files.length || p.disabledReason) return;
          // 글 없이 사진·파일만 복사했으면 붙여넣기를 첨부로 바꾼다(글이 함께 있으면 글도 붙인다)
          if (!e.clipboardData.getData('text/plain')) e.preventDefault();
          addFiles(files);
        }}
        value={text}
        rows={1}
        placeholder={
          p.disabledReason ??
          (p.running ? '답변 중에도 보낼 수 있어요 — Enter 지금 보내기 · ⌘Enter 끝나면 보내기' : (p.placeholder ?? `${AGENT_LABEL[p.agent]}에게 보낼 말 — / 스킬, Enter 보내기, Shift+Enter 줄바꿈`))
        }
        disabled={Boolean(p.disabledReason)}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (menuOpen && !e.nativeEvent.isComposing) {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((a) => (a + 1) % matches.length);
              return;
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((a) => (a - 1 + matches.length) % matches.length);
              return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
              e.preventDefault();
              insertSkill(matches[active]);
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setDismissed(true);
              return;
            }
          }
          // 한글 조합 중 Enter는 글자를 확정하는 키라 보내지 않는다(마지막 글자 중복·누락 방지)
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            // ⌘Enter: 답변 중이면 끝난 뒤에 보내도록 기다리게 둔다
            void send((e.metaKey || e.ctrlKey) && p.running ? 'queue' : 'now');
          }
        }}
      />
      <div className="composer-bar">
        <button
          className="att-btn"
          title={inApp ? '사진·파일·폴더 넣기 — 폴더는 복사하지 않고 연결해요. 끌어다 놓아도 돼요' : '사진·파일 넣기 — ⌘V로 붙여넣거나 끌어다 놓아도 돼요'}
          aria-label={inApp ? '사진·파일·폴더 넣기' : '사진·파일 넣기'}
          disabled={Boolean(p.disabledReason)}
          onClick={() => (inApp ? void pickInApp() : fileRef.current?.click())}
        >
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
            <path d="M13.2 7.4 8 12.6a3.3 3.3 0 0 1-4.7-4.7l5.4-5.4a2.2 2.2 0 0 1 3.1 3.1L6.4 11a1.1 1.1 0 0 1-1.6-1.6l4.9-4.9" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            addFiles([...(e.target.files ?? [])]);
            e.target.value = '';
          }}
        />
        <div className={`seg ${p.agent}`} role="radiogroup" aria-label="에이전트">
          <span className="seg-thumb" aria-hidden />
          {(['claude', 'codex'] as AgentName[]).map((a) => (
            <button key={a} role="radio" aria-checked={p.agent === a} className={`seg-btn ${a} ${p.agent === a ? 'on' : ''}`} onClick={() => p.onAgent(a)}>
              <span className={`dot ${a}`} />
              {AGENT_LABEL[a]}
            </button>
          ))}
        </div>
        {p.modelOptions && p.onModel && (
          <Dropdown
            label={`${AGENT_LABEL[p.agent]} 모델`}
            value={p.model ?? ''}
            onChange={p.onModel}
            width={330}
            options={p.modelOptions[p.agent].map((m) => ({ value: m.value, label: m.label, hint: m.hint, icon: <span className={`model-ico ${p.agent}`}>✦</span>, tone: `model ${p.agent}` }))}
            renderValue={(o) => (
              <>
                <span className={`model-ico ${p.agent}`}>✦</span>
                <span className="dd-value">{o?.label ?? '기본'}</span>
              </>
            )}
          />
        )}
        <Dropdown label="권한" value={p.permission} options={PERM_OPTIONS} onChange={p.onPermission} width={320} title={PERM_HELP[p.permission]} />
        {p.agent === 'codex' && p.onViaApp && (
          <span className={`app-sw ${p.viaApp ? 'on' : ''}`}>
            <Switch
              checked={Boolean(p.viaApp)}
              onChange={p.onViaApp}
              label="Codex 앱으로"
              title="켜면 이 메시지를 Codex 앱이 직접 답해요. 앱의 브라우저·Chrome·컴퓨터 유즈를 쓸 수 있고, Codex 앱의 같은 대화에 그대로 남아요. 모델·권한은 Codex 앱 설정을 따라요."
            />
          </span>
        )}
        {p.agent === 'claude' && p.onChrome && (
          <span className={`chrome-sw ${p.chrome ? 'on' : ''} ${p.permission}`}>
            <Switch
              checked={Boolean(p.chrome)}
              onChange={p.onChrome}
              label="Chrome"
              title={
                p.permission === 'read'
                  ? 'Chrome 제어: 읽기 전용에서는 페이지 읽기·찾기·탭 열기만 해요(클릭·입력은 막혀요)'
                  : '켜면 Claude가 확인 없이 실제 Chrome에서 클릭·입력할 수 있어요(로그인된 사이트 포함). 필요할 때만 켜세요.'
              }
            />
          </span>
        )}
        {p.extra}
        <span className="grow" />
        {p.running && hasContent && (
          <button className="btn ghost queue-send" disabled={blocked} onClick={() => void send('queue')} title="지금 답변이 끝나면 보내요">
            끝나면 <kbd>⌘↵</kbd>
          </button>
        )}
        {p.running && (
          <button className={`btn stop ${hasContent ? 'icon' : ''}`} onClick={p.onStop} title="지금 답변 멈추기">
            ■{hasContent ? '' : ' 멈추기'}
          </button>
        )}
        {(!p.running || hasContent) && (
          <button
            className={`btn send ${p.agent}`}
            disabled={!hasContent || blocked}
            onClick={() => void send('now')}
            title={p.running ? '지금 답변에 바로 끼워 넣어요(Claude는 다음 단계에서 읽고, Codex는 멈춘 뒤 이어서 답해요)' : undefined}
          >
            {p.running ? '지금' : '보내기'} <kbd>↵</kbd>
          </button>
        )}
      </div>
    </div>
  );
}

/** 파일 종류별 작은 표시 */
function fileIcon(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'pdf') return 'PDF';
  if (['xls', 'xlsx', 'csv', 'numbers'].includes(ext)) return '표';
  if (['doc', 'docx', 'hwp', 'hwpx', 'pages', 'rtf'].includes(ext)) return '문서';
  if (['zip', 'tar', 'gz', '7z'].includes(ext)) return '압축';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'svg', 'bmp', 'tiff'].includes(ext)) return '그림';
  return ext && ext.length <= 4 ? ext.toUpperCase() : '파일';
}
