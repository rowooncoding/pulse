import { memo, useMemo, useState } from 'react';
import { ALIAS, hljs } from './CodeBlock';
import type { DiffFile, DiffLine } from './diffParse';

const STATUS_LABEL: Record<DiffFile['status'], string> = { A: '새 파일', M: '수정', D: '삭제', R: '이름 바뀜' };
/** 한 파일에서 처음에 보여 줄 줄 수(나머지는 "더 보기") */
const FIRST_LINES = 400;

function langOf(file: string): string | undefined {
  const ext = file.split('.').pop()?.toLowerCase() ?? '';
  const l = ALIAS[ext] ?? ext;
  return hljs.getLanguage(l) ? l : undefined;
}

/** 줄 단위 문법 강조(여러 줄 주석·문자열은 정확하지 않을 수 있다) */
function hl(text: string, lang?: string): string | undefined {
  if (!lang || text.length > 2000) return undefined;
  try {
    return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
  } catch {
    return undefined;
  }
}

/** +/− 비율 막대(5칸) */
export function DiffBar({ add, del }: { add: number; del: number }) {
  const total = add + del;
  const a = total ? Math.round((add / total) * 5) : 0;
  const d = total ? Math.min(5 - a, Math.round((del / total) * 5)) : 0;
  return (
    <span className="dbar" aria-hidden>
      {Array.from({ length: 5 }, (_, i) => (
        <i key={i} className={i < a ? 'a' : i < a + d ? 'd' : ''} />
      ))}
    </span>
  );
}

function Line({ l, lang }: { l: DiffLine; lang?: string }) {
  const html = useMemo(() => (l.t === '\\' ? undefined : hl(l.text, lang)), [l, lang]);
  const cls = l.t === '+' ? 'add' : l.t === '-' ? 'del' : l.t === '\\' ? 'note' : '';
  return (
    <div className={`dl ${cls}`}>
      <span className="ln">{l.o ?? ''}</span>
      <span className="ln">{l.n ?? ''}</span>
      <span className="sg">{l.t === '\\' ? '' : l.t === ' ' ? '' : l.t}</span>
      {html !== undefined ? <code dangerouslySetInnerHTML={{ __html: html || ' ' }} /> : <code>{l.text || ' '}</code>}
    </div>
  );
}

const FileCard = memo(function FileCard({ f, dirty, open, onToggle }: { f: DiffFile; dirty: boolean; open: boolean; onToggle: () => void }) {
  const [all, setAll] = useState(false);
  const lang = useMemo(() => langOf(f.path), [f.path]);
  const slash = f.path.lastIndexOf('/');
  const dir = slash >= 0 ? f.path.slice(0, slash + 1) : '';
  const name = f.path.slice(slash + 1);
  let shown = 0;
  return (
    <div className={`dfile ${open ? 'open' : ''}`}>
      <button className="dfile-head" onClick={onToggle} aria-expanded={open} title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>
        <span className={`chev ${open ? 'open' : ''}`}>▸</span>
        <span className={`dstat ${f.status}`} title={STATUS_LABEL[f.status]}>
          {f.status}
        </span>
        <span className="dpath">
          <span className="ddir">{dir}</span>
          <b>{name}</b>
        </span>
        {dirty && <span className="ddirty" title="아직 커밋하지 않은 변경" />}
        <span className="dnum">
          {f.add > 0 && <span className="a">+{f.add}</span>}
          {f.del > 0 && <span className="d">−{f.del}</span>}
        </span>
      </button>
      {open && (
        <div className="dbody">
          {f.oldPath && <div className="dnote">이름 바뀜: {f.oldPath} → {f.path}</div>}
          {f.binary && <div className="dnote">바이너리 파일이라 내용을 보여 줄 수 없어요</div>}
          {!f.binary && f.hunks.length === 0 && <div className="dnote">{f.status === 'R' ? '내용은 그대로예요' : '내용 변경 없음(권한·모드만 바뀜)'}</div>}
          {f.hunks.map((h, i) => {
            if (!all && shown >= FIRST_LINES) return null;
            const room = all ? h.lines.length : FIRST_LINES - shown;
            const lines = h.lines.slice(0, room);
            shown += lines.length;
            return (
              <div key={i} className="dhunk">
                <div className="dhunk-head">
                  <span title={`원래 파일 ${h.oldStart}번째 줄 → 바뀐 파일 ${h.newStart}번째 줄`}>{h.newStart}줄~</span>
                  {h.ctx && <code>{h.ctx}</code>}
                </div>
                {lines.map((l, j) => (
                  <Line key={j} l={l} lang={lang} />
                ))}
              </div>
            );
          })}
          {!all && f.lineCount > FIRST_LINES && (
            <button className="dmore" onClick={() => setAll(true)}>
              나머지 {f.lineCount - FIRST_LINES}줄 더 보기
            </button>
          )}
        </div>
      )}
    </div>
  );
});

/** 변경된 파일 목록 + 펼치면 줄 단위 diff */
export function DiffView({ files, dirty, open, onToggle }: { files: DiffFile[]; dirty: Set<string>; open: Set<string>; onToggle: (path: string) => void }) {
  return (
    <div className="dfiles">
      {files.map((f) => (
        <FileCard key={f.path} f={f} dirty={dirty.has(f.path)} open={open.has(f.path)} onToggle={() => onToggle(f.path)} />
      ))}
    </div>
  );
}
