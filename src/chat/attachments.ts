// 대화에 붙인 사진·파일
// - 사진: ~/.ai-status/attachments/<id>.<확장자>. 에이전트에는 이미지 블록(Claude)·--image(Codex)로 보낸다
// - 파일: ~/.ai-status/attachments/<id>/<원래 이름>. 에이전트에는 경로를 알려 주고 자기 도구로 읽게 한다
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ATTACH_DIR = path.join(os.homedir(), '.ai-status', 'attachments');

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/** 한 장 최대 크기(올릴 때). Claude는 한 장에 5MB까지 받아서 그보다 크면 줄인다 */
export const MAX_UPLOAD = 20 * 1024 * 1024;
const CLAUDE_MAX = 3.5 * 1024 * 1024;

/** 아이디는 우리가 지은 모양만 받는다(경로를 벗어나는 이름 막기) */
const ID_RE = /^[a-z0-9]{6,40}\.(png|jpg|gif|webp)$/;

export function isImageMime(mime: string): boolean {
  return mime in EXT;
}

/** 사진을 저장하고 아이디를 돌려준다. 너무 크면(macOS sips로) 긴 변 2400px로 줄인다 */
export function saveAttachment(buf: Buffer, mime: string): string {
  const ext = EXT[mime];
  if (!ext) throw new Error('PNG·JPEG·GIF·WebP 사진만 넣을 수 있어요');
  fs.mkdirSync(ATTACH_DIR, { recursive: true });
  const id = `${Date.now().toString(36)}${crypto.randomBytes(5).toString('hex')}.${ext}`;
  const file = path.join(ATTACH_DIR, id);
  fs.writeFileSync(file, buf);
  if (buf.length > CLAUDE_MAX && (ext === 'png' || ext === 'jpg')) {
    try {
      execFileSync('sips', ['-Z', '2400', file], { stdio: 'ignore', timeout: 20_000 });
    } catch {
      // 줄이지 못하면 그대로 둔다(Claude가 거절하면 오류로 보인다)
    }
  }
  return id;
}

/** 아이디 → 파일 경로(없거나 모양이 틀리면 undefined) */
export function attachmentPath(id: string): string | undefined {
  if (!ID_RE.test(id)) return undefined;
  const file = path.join(ATTACH_DIR, id);
  return fs.existsSync(file) ? file : undefined;
}

export function attachmentMime(id: string): string {
  return MIME[id.split('.').pop() ?? ''] ?? 'application/octet-stream';
}

/** 보낼 사진 목록 확인: 모양이 틀리거나 없는 사진이 있으면 오류 */
export function checkImages(ids: unknown): string[] {
  if (ids === undefined || ids === null) return [];
  if (!Array.isArray(ids)) throw new Error('사진 목록 형식이 틀려요');
  if (ids.length > 10) throw new Error('사진은 한 번에 10장까지 보낼 수 있어요');
  return ids.map((x) => {
    const id = String(x);
    if (!attachmentPath(id)) throw new Error('보낼 사진을 찾지 못했어요. 다시 넣어 주세요.');
    return id;
  });
}

/** Claude stream-json의 이미지 블록 */
export function claudeImageBlock(id: string) {
  const file = attachmentPath(id);
  if (!file) return undefined;
  return { type: 'image', source: { type: 'base64', media_type: attachmentMime(id), data: fs.readFileSync(file).toString('base64') } };
}

/**
 * 사진을 직접 붙일 수 없는 곳(Codex 앱 대기열 — codex queue는 글만 받는다)에 보내는 사진 안내.
 * Codex는 view_image 도구로 로컬 사진을 열어 볼 수 있어 경로를 알려 준다.
 */
export function imagesNote(ids: string[]): string {
  const paths = ids.map(attachmentPath).filter((f): f is string => Boolean(f));
  if (!paths.length) return '';
  return ['', '', `[첨부 사진 ${paths.length}장 — 사용자가 함께 보낸 사진이에요. 답하기 전에 view_image 도구로 아래 경로의 사진을 열어 직접 봐 주세요]`, ...paths.map((f) => `- ${f}`)].join('\n');
}

// ── 파일(사진이 아닌 첨부) ──

/** 파일 한 개 최대 크기 */
export const MAX_FILE = 50 * 1024 * 1024;
const FILE_ID_RE = /^f[a-z0-9]{6,40}$/;

export interface FileInfo {
  id: string;
  name: string;
  size: number;
  path: string;
}

/** 파일 이름 다듬기: 경로 글자·제어 문자를 빼고, 숨김 파일이 되지 않게, 최대 120자(확장자는 남긴다) */
function cleanName(name: string): string {
  let n = path.basename(name.replace(/\\/g, '/')).replace(/[\u0000-\u001f/:]/g, '_').trim();
  n = n.replace(/^\.+/, '');
  if (n.length > 120) {
    const ext = path.extname(n).slice(0, 16);
    n = n.slice(0, 120 - ext.length) + ext;
  }
  return n || 'file';
}

/** 파일을 저장하고 정보를 돌려준다 */
export function saveFile(buf: Buffer, name: string): FileInfo {
  const id = `f${Date.now().toString(36)}${crypto.randomBytes(5).toString('hex')}`;
  const dir = path.join(ATTACH_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, cleanName(name));
  fs.writeFileSync(file, buf);
  return { id, name: path.basename(file), size: buf.length, path: file };
}

/** 아이디 → 파일 정보(없거나 모양이 틀리면 undefined) */
export function fileInfo(id: string): FileInfo | undefined {
  if (!FILE_ID_RE.test(id)) return undefined;
  const dir = path.join(ATTACH_DIR, id);
  try {
    const name = fs.readdirSync(dir).find((n) => !n.startsWith('.'));
    if (!name) return undefined;
    const file = path.join(dir, name);
    return { id, name, size: fs.statSync(file).size, path: file };
  } catch {
    return undefined;
  }
}

/** 보낼 파일 목록 확인 */
export function checkFiles(ids: unknown): FileInfo[] {
  if (ids === undefined || ids === null) return [];
  if (!Array.isArray(ids)) throw new Error('파일 목록 형식이 틀려요');
  if (ids.length > 10) throw new Error('파일은 한 번에 10개까지 보낼 수 있어요');
  return ids.map((x) => {
    const f = fileInfo(String(x));
    if (!f) throw new Error('보낼 파일을 찾지 못했어요. 다시 넣어 주세요.');
    return f;
  });
}

/** 파일 지우기(폴더째) */
export function removeFile(id: string) {
  if (FILE_ID_RE.test(id)) fs.rmSync(path.join(ATTACH_DIR, id), { recursive: true, force: true });
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

/** 에이전트에 보내는 지시문 끝에 붙이는 첨부 파일 안내 */
export function filesNote(files: { name: string; size: number; path: string }[]): string {
  if (!files.length) return '';
  return [
    '',
    '',
    `[첨부 파일 ${files.length}개 — 사용자가 함께 보낸 파일이에요. 필요하면 아래 경로에서 열어 읽어 주세요]`,
    ...files.map((f) => `- ${f.path} (${fmtSize(f.size)})`),
  ].join('\n');
}

// ── 연결한 폴더(복사하지 않고 원래 자리를 알려 준다) ──

export interface LinkedFolder {
  path: string;
  name: string;
}

/** 너무 넓어서 통째로 맡기면 안 되는 폴더 */
function tooBroad(p: string): boolean {
  const home = os.homedir();
  return p === '/' || p === home || p === path.dirname(home) || /^\/(System|Library|Applications|Volumes|private|usr|bin|sbin|etc|var|opt)(\/[^/]+)?$/.test(p);
}

/** 연결할 폴더 확인: 있는 폴더의 절대 경로만, 홈·루트처럼 너무 넓은 곳은 막는다 */
export function checkFolders(list: unknown): LinkedFolder[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error('폴더 목록 형식이 틀려요');
  if (list.length > 5) throw new Error('폴더는 한 번에 5개까지 연결할 수 있어요');
  return list.map((x) => {
    const p = path.resolve(String(x));
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      throw new Error(`폴더를 찾지 못했어요: ${p}`);
    }
    if (!st.isDirectory()) throw new Error(`폴더가 아니에요: ${p}`);
    if (tooBroad(p)) throw new Error(`너무 넓은 폴더라 연결할 수 없어요: ${p} — 그 안의 작업 폴더를 골라 주세요`);
    return { path: p, name: path.basename(p) };
  });
}

/** 지시문 끝에 붙이는 연결 폴더 안내 */
export function foldersNote(folders: LinkedFolder[]): string {
  if (!folders.length) return '';
  return [
    '',
    '',
    `[연결한 폴더 ${folders.length}개 — 복사본이 아니라 원래 자리에 있는 폴더예요. 필요하면 열어 읽되, 사용자가 시키지 않으면 이 폴더의 파일은 고치지 마세요]`,
    ...folders.map((f) => `- ${f.path}`),
  ].join('\n');
}

/**
 * 앱(메뉴바)에서 끌어다 놓거나 고른 경로를 첨부로 바꾼다: 폴더는 연결, 사진은 사진으로, 나머지 파일은 복사해 둔다.
 * (화면은 웹이라 진짜 경로를 모르고, 앱이 알려 준 경로를 서버가 직접 읽는다)
 */
export type Imported = { kind: 'image'; id: string; name: string; size: number } | ({ kind: 'file' } & FileInfo) | ({ kind: 'folder' } & LinkedFolder);

const IMG_EXT: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

export function importPaths(list: unknown): Imported[] {
  if (!Array.isArray(list) || !list.length) throw new Error('넣을 경로가 없어요');
  if (list.length > 10) throw new Error('한 번에 10개까지 넣을 수 있어요');
  return list.map((x) => {
    const p = path.resolve(String(x));
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      throw new Error(`찾지 못했어요: ${p}`);
    }
    if (st.isDirectory()) return { kind: 'folder' as const, ...checkFolders([p])[0] };
    if (!st.isFile()) throw new Error(`파일이나 폴더가 아니에요: ${p}`);
    const mime = IMG_EXT[path.extname(p).toLowerCase()];
    if (mime && st.size <= MAX_UPLOAD) return { kind: 'image' as const, id: saveAttachment(fs.readFileSync(p), mime), name: path.basename(p), size: st.size };
    if (st.size > MAX_FILE) throw new Error(`파일이 너무 커요(최대 ${MAX_FILE / 1024 / 1024}MB): ${path.basename(p)}`);
    return { kind: 'file' as const, ...saveFile(fs.readFileSync(p), path.basename(p)) };
  });
}

/** 작업 공간으로 쓸 폴더 정보: git 저장소인지(워크트리·자동 교차 리뷰를 쓸 수 있는지) */
export function folderInfo(p0: string): { path: string; name: string; git: boolean } {
  const f = checkFolders([p0])[0];
  let git = false;
  try {
    execFileSync('git', ['-C', f.path, 'rev-parse', '--show-toplevel'], { stdio: 'ignore', timeout: 3000 });
    git = true;
  } catch {
    git = false;
  }
  return { ...f, git };
}
