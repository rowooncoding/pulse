// 첫 메시지로 워크트리 브랜치 이름 짓기: feature/… 또는 fix/…
import { execFile } from 'node:child_process';
import os from 'node:os';

export type BranchType = 'feature' | 'fix';

const FIX_WORDS = /버그|오류|에러|고쳐|고치|안\s?되|안\s?돼|안\s?먹|깨지|깨져|실패|\bfix|\bbug|\berror|crash|broken/i;

/** 모델 없이 바로 고르는 종류(이름을 정하기 전 임시 브랜치와, 모델이 실패했을 때 사용) */
export function guessType(text: string): BranchType {
  return FIX_WORDS.test(text) ? 'fix' : 'feature';
}

/** 브랜치에 쓸 수 있는 글자만: 영문 소문자·숫자·하이픈, 최대 40자 */
export function cleanSlug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 40)
    .replace(/^-|-$/g, '');
}

const SYSTEM = [
  'You name git branches for a coding task.',
  'Reply with ONLY one line of JSON: {"type":"fix"|"feature","slug":"..."}.',
  'type is "fix" when the task repairs a bug, error, or broken behavior; otherwise "feature".',
  'slug is 2-5 lowercase English words joined by hyphens (a-z, 0-9), at most 40 characters, describing the task.',
  'Example: {"type":"feature","slug":"user-profile-page"}',
].join(' ');

/**
 * Claude Haiku에게 짧게 물어 이름을 받는다(약 4초, 한 번에 $0.0002 안팎).
 * 도구·MCP·설정·세션 기록 없이 실행해 빠르고, Pulse의 세션 목록에도 남지 않는다. 실패하면 undefined.
 */
export function suggestBranch(text: string, env: NodeJS.ProcessEnv): Promise<{ type: BranchType; slug: string } | undefined> {
  const args = [
    '-p',
    '--model',
    'haiku',
    '--tools',
    '',
    '--no-session-persistence',
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--system-prompt',
    SYSTEM,
    '--output-format',
    'json',
    text.slice(0, 2000),
  ];
  return new Promise((resolve) => {
    const child = execFile('claude', args, { cwd: os.tmpdir(), env, timeout: 30_000, maxBuffer: 1_000_000 }, (e, out) => {
      if (e) return resolve(undefined);
      try {
        const result = String(JSON.parse(out).result ?? '');
        const m = result.match(/\{[^{}]*\}/);
        if (!m) return resolve(undefined);
        const j = JSON.parse(m[0]) as { type?: string; slug?: string };
        const slug = cleanSlug(String(j.slug ?? ''));
        if (!slug) return resolve(undefined);
        resolve({ type: j.type === 'fix' ? 'fix' : 'feature', slug });
      } catch {
        resolve(undefined);
      }
    });
    child.stdin?.end();
  });
}
