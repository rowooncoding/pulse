import { useEffect, useRef, useState } from 'react';
import { THEMES, type ThemeId } from './index';

/** 사이드바 위쪽 팔레트 버튼 → 테마 고르기 창(미리보기 카드) */
export function ThemePicker({ value, onChange }: { value: ThemeId; onChange: (t: ThemeId) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="theme-picker" ref={root}>
      <button className={`icon-btn theme-btn ${open ? 'on' : ''}`} title="테마 바꾸기" aria-label="테마 바꾸기" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M8 1.75a6.25 6.25 0 1 0 0 12.5c.9 0 1.3-.55 1.3-1.15 0-.7-.6-1-.6-1.65 0-.7.55-1.2 1.3-1.2h1.5a3.25 3.25 0 0 0 3.25-3.25C14.75 4.2 11.75 1.75 8 1.75Z" />
          <circle cx="5" cy="6.5" r=".9" fill="currentColor" />
          <circle cx="8" cy="4.6" r=".9" fill="currentColor" />
          <circle cx="11" cy="6.3" r=".9" fill="currentColor" />
        </svg>
      </button>
      {open && (
        <div className="theme-menu" role="listbox" aria-label="테마">
          <div className="dd-head">테마</div>
          {THEMES.map((t) => (
            <button
              key={t.id}
              role="option"
              aria-selected={value === t.id}
              className={`theme-opt ${value === t.id ? 'sel' : ''}`}
              onClick={() => {
                onChange(t.id);
                setOpen(false);
              }}
            >
              <span className="theme-thumb" style={{ background: t.preview }} />
              <span className="theme-text">
                <b>{t.name}</b>
                <span>{t.desc}</span>
              </span>
              {value === t.id && <span className="theme-check">✓</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
