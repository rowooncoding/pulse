import { useMemo, useState, type ReactNode } from 'react';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

// 자주 보는 언어만 등록한다(전체를 넣으면 화면 파일이 1MB 가까이 커진다)
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('css', css);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('java', java);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('kotlin', kotlin);
hljs.registerLanguage('python', python);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('swift', swift);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('yaml', yaml);

export const ALIAS: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', html: 'xml', vue: 'xml', svg: 'xml', yml: 'yaml',
  py: 'python', kt: 'kotlin', patch: 'diff', jsonc: 'json', json5: 'json', scss: 'css',
};
const LABEL: Record<string, string> = {
  typescript: 'TypeScript', javascript: 'JavaScript', bash: 'Shell', json: 'JSON', css: 'CSS', diff: 'Diff', java: 'Java',
  kotlin: 'Kotlin', python: 'Python', sql: 'SQL', swift: 'Swift', xml: 'HTML/XML', yaml: 'YAML', markdown: 'Markdown', text: '텍스트',
};
const MARKDOWN = new Set(['md', 'markdown', 'mdx']);
const TEXT = new Set(['', 'text', 'txt', 'plaintext', 'log', 'output']);
const COLLAPSE_LINES = 30;

/** 언어 표시가 없어도 제목·목록·굵은 글씨가 섞여 있으면 마크다운으로 본다 */
function looksLikeMarkdown(code: string): boolean {
  const heading = /^#{1,6}\s+\S/m.test(code);
  const list = /^\s*(?:[-*]|\d+\.)\s+\S/m.test(code);
  const bold = /\*\*[^*\n]+\*\*/.test(code);
  return heading && (list || bold);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 앱 웹 화면에서 클립보드 API가 막히면 예전 방식으로
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

/**
 * 답변 속 코드 박스: 머리 줄(언어·줄 수·복사) + 본문.
 * - 마크다운(```md 또는 표시 없이 마크다운처럼 보이는 글)은 렌더링한 미리보기가 기본, 원문으로 바꿔 볼 수 있다. 복사는 항상 원문.
 * - 일반 글·로그는 긴 줄을 접어(줄바꿈) 가로 스크롤 없이 보여 준다.
 * - 코드는 문법 강조, 줄바꿈은 켜고 끌 수 있다. 30줄이 넘으면 접어 둔다.
 */
export function CodeBlock({ lang: rawLang, code, renderMarkdown }: { lang: string; code: string; renderMarkdown: (md: string) => ReactNode }) {
  const lang = rawLang.toLowerCase();
  const isMd = MARKDOWN.has(lang) || (TEXT.has(lang) && looksLikeMarkdown(code));
  const hl = ALIAS[lang] ?? lang;
  const known = Boolean(hljs.getLanguage(hl));
  const isText = !isMd && !known;

  const [view, setView] = useState<'preview' | 'raw'>(isMd ? 'preview' : 'raw');
  // 글·마크다운 원문은 줄바꿈해서 가로 스크롤 없이, 코드는 원래 모양대로
  const [wrap, setWrap] = useState(isText || isMd);
  const [copied, setCopied] = useState(false);
  const lines = code.split('\n').length;
  const [expanded, setExpanded] = useState(lines <= COLLAPSE_LINES);

  const html = useMemo(() => {
    if (!known || view === 'preview') return undefined;
    try {
      return hljs.highlight(code, { language: hl, ignoreIllegals: true }).value;
    } catch {
      return undefined;
    }
  }, [code, hl, known, view]);

  const label = isMd ? 'Markdown' : LABEL[hl] ?? (lang ? lang : '텍스트');

  return (
    <div className={`codebox ${isMd ? 'md-doc' : ''} ${expanded ? '' : 'collapsed'}`}>
      <div className="codebox-head">
        <span className={`codebox-lang ${isMd ? 'md' : hl}`}>{label}</span>
        <span className="codebox-lines">{lines}줄</span>
        <span className="grow" />
        {isMd && (
          <span className="codebox-seg" role="tablist" aria-label="보기">
            <button role="tab" aria-selected={view === 'preview'} className={view === 'preview' ? 'on' : ''} onClick={() => setView('preview')}>
              미리보기
            </button>
            <button role="tab" aria-selected={view === 'raw'} className={view === 'raw' ? 'on' : ''} onClick={() => setView('raw')}>
              원문
            </button>
          </span>
        )}
        {!(isMd && view === 'preview') && (
          <button className={`codebox-btn ${wrap ? 'on' : ''}`} onClick={() => setWrap((v) => !v)} title="긴 줄 줄바꿈">
            ↩ 줄바꿈
          </button>
        )}
        <button
          className={`codebox-btn copy ${copied ? 'done' : ''}`}
          onClick={async () => {
            if (await copyText(code)) {
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            }
          }}
          title={isMd ? '원문(마크다운)을 복사해요 — MR 댓글 등에 그대로 붙여 넣을 수 있어요' : '복사'}
        >
          {copied ? '✓ 복사됨' : '복사'}
        </button>
      </div>
      <div className="codebox-body">
        {isMd && view === 'preview' ? (
          <div className="md codebox-preview">{renderMarkdown(code)}</div>
        ) : (
          <pre className={wrap ? 'wrap' : ''}>
            {html !== undefined ? <code className={`hljs language-${hl}`} dangerouslySetInnerHTML={{ __html: html }} /> : <code>{code}</code>}
          </pre>
        )}
        {!expanded && (
          <button className="codebox-more" onClick={() => setExpanded(true)}>
            {lines}줄 모두 펼치기 ▾
          </button>
        )}
      </div>
    </div>
  );
}
export { hljs };
