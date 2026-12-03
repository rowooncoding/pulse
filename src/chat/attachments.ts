// 대화에 붙인 사진: ~/.ai-status/attachments/<id>.<확장자>에 저장하고, 에이전트에는 파일(Codex)·이미지 블록(Claude)으로 보낸다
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
