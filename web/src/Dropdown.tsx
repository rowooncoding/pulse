import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';

export interface Option<T extends string> {
  value: T;
  label: string;
  /** 옵션 아래 작은 설명 */
  hint?: string;
  icon?: ReactNode;
  /** 색 이름(CSS 클래스): read, edit, full, repo … */
  tone?: string;
}

/**
 * 유리 드롭다운: 입력칸이 화면 아래에 있어 기본으로 위로 열린다.
 * 키보드 ↑↓ 이동, Enter 고르기, Esc 닫기. 옵션이 많으면 검색칸을 보여 준다.
 */
export function Dropdown<T extends string>(p: {
  value: T;
  options: Option<T>[];
  onChange: (v: T) => void;
  label: string;
  /** 버튼에 보일 내용(없으면 고른 옵션의 아이콘 + 이름) */
  renderValue?: (o: Option<T> | undefined) => ReactNode;
  searchable?: boolean;
  width?: number;
  title?: string;
  /** 메뉴를 열 방향(기본 위: 입력칸이 화면 아래에 있어서) */
  placement?: 'up' | 'down';
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const listId = useId();

  const current = p.options.find((o) => o.value === p.value);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? p.options.filter((o) => `${o.label} ${o.hint ?? ''}`.toLowerCase().includes(q)) : p.options;
  }, [p.options, query]);

  // 바깥을 누르면 닫는다
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActive(Math.max(0, p.options.findIndex((o) => o.value === p.value)));
      setTimeout(() => search.current?.focus(), 0);
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (o: Option<T> | undefined) => {
    if (!o) return;
    p.onChange(o.value);
    setOpen(false);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      setOpen(true);
      return;
    }
    if (!open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => Math.min(shown.length - 1, a + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick(shown[active]);
    }
  };

  return (
    <div className={`dd ${open ? 'open' : ''} ${current?.tone ?? ''} ${p.placement === 'down' ? 'down' : ''}`} ref={root} onKeyDown={onKey}>
      <button
        type="button"
        className="dd-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={p.label}
        title={p.title}
        onClick={() => setOpen((v) => !v)}
      >
        {p.renderValue ? (
          p.renderValue(current)
        ) : (
          <>
            {current?.icon && <span className="dd-ico">{current.icon}</span>}
            <span className="dd-value">{current?.label ?? '선택'}</span>
          </>
        )}
        <svg className="dd-chev" viewBox="0 0 12 12" width="10" height="10" aria-hidden>
          <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="dd-menu" style={{ width: p.width }} role="presentation">
          <div className="dd-head">{p.label}</div>
          {p.searchable && (
            <input
              ref={search}
              className="dd-search"
              placeholder="찾기…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
            />
          )}
          <ul id={listId} role="listbox" aria-label={p.label} className="dd-list">
            {shown.map((o, i) => (
              <li
                key={o.value}
                role="option"
                aria-selected={o.value === p.value}
                className={`dd-opt ${o.tone ?? ''} ${i === active ? 'active' : ''} ${o.value === p.value ? 'sel' : ''}`}
                style={{ '--i': i } as CSSProperties}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(o)}
              >
                {o.icon && <span className="dd-ico">{o.icon}</span>}
                <span className="dd-text">
                  <span className="dd-label">{o.label}</span>
                  {o.hint && <span className="dd-hint">{o.hint}</span>}
                </span>
                {o.value === p.value && (
                  <svg className="dd-check" viewBox="0 0 16 16" width="14" height="14" aria-hidden>
                    <path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </li>
            ))}
            {shown.length === 0 && <li className="dd-empty">맞는 항목이 없어요</li>}
          </ul>
        </div>
      )}
    </div>
  );
}

/** 켜고 끄는 스위치 */
export function Switch(p: { checked: boolean; onChange: (v: boolean) => void; label: string; title?: string }) {
  return (
    <button type="button" role="switch" aria-checked={p.checked} className={`switch ${p.checked ? 'on' : ''}`} onClick={() => p.onChange(!p.checked)} title={p.title}>
      <span className="switch-track">
        <span className="switch-knob" />
      </span>
      <span className="switch-label">{p.label}</span>
    </button>
  );
}

/* ── 아이콘(선 아이콘, currentColor) ── */
const svg = (d: ReactNode) => (
  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {d}
  </svg>
);
export const Icons = {
  eye: svg(
    <>
      <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8Z" />
      <circle cx="8" cy="8" r="2" />
    </>,
  ),
  pencil: svg(
    <>
      <path d="M10.5 2.5 13.5 5.5 5.5 13.5H2.5V10.5Z" />
      <path d="M9 4 12 7" />
    </>,
  ),
  bolt: svg(<path d="M9 1.5 3 9h4.5L7 14.5 13 7H8.5Z" />),
  folder: svg(<path d="M1.5 4.5a1 1 0 0 1 1-1h3.5l1.5 1.5h6a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1Z" />),
};
