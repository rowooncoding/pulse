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
