import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AGENT_LABEL, PERM_HELP, PERM_LABEL, api, type AgentName, type ModelOptions, type Permission, type SkillInfo } from './api';
import { Dropdown, Icons, Switch, type Option } from './Dropdown';

const SOURCE_LABEL: Record<SkillInfo['source'], string> = { user: '내 스킬', project: '이 저장소', plugin: '플러그인', system: '기본' };

const PERM_OPTIONS: Option<Permission>[] = [
  { value: 'read', label: PERM_LABEL.read, hint: PERM_HELP.read, icon: Icons.eye, tone: 'read' },
  { value: 'edit', label: PERM_LABEL.edit, hint: PERM_HELP.edit, icon: Icons.pencil, tone: 'edit' },
  { value: 'full', label: PERM_LABEL.full, hint: PERM_HELP.full, icon: Icons.bolt, tone: 'full' },
];

/** 입력칸: [Claude Code | Codex] [권한] + 여러 줄 입력 + 보내기/멈추기 */
export function Composer(p: {
  agent: AgentName;
  onAgent: (a: AgentName) => void;
  permission: Permission;
  onPermission: (x: Permission) => void;
  onSend: (text: string) => Promise<void> | void;
  running?: boolean;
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

  const blocked = Boolean(p.disabledReason) || p.running || sending;
  const send = async () => {
    const t = text.trim();
    if (!t || blocked) return;
    setSending(true);
    try {
      await p.onSend(t);
      setText('');
    } catch {
      // 실패하면 입력한 글을 그대로 둔다(알림은 보내는 쪽에서 띄운다)
    } finally {
      setSending(false);
      ref.current?.focus();
    }
  };

  return (
    <div className={`composer ${p.agent} ${p.running ? 'running' : ''}`}>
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
      <textarea
        ref={ref}
        value={text}
        rows={1}
        placeholder={p.disabledReason ?? p.placeholder ?? `${AGENT_LABEL[p.agent]}에게 보낼 말 — / 스킬, Enter 보내기, Shift+Enter 줄바꿈`}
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
            void send();
          }
        }}
      />
      <div className="composer-bar">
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
        {p.running ? (
          <button className="btn stop" onClick={p.onStop}>
            ■ 멈추기
          </button>
        ) : (
          <button className={`btn send ${p.agent}`} disabled={!text.trim() || blocked} onClick={() => void send()}>
            보내기 ↵
          </button>
        )}
      </div>
    </div>
  );
}
