// git의 unified diff 글을 파일 → 묶음(hunk) → 줄로 나눈다

export interface DiffLine {
  /** '+' 추가, '-' 삭제, ' ' 그대로, '\\' "파일 끝에 줄바꿈 없음" 같은 안내 */
  t: '+' | '-' | ' ' | '\\';
  text: string;
  /** 원래 파일 줄 번호 / 바뀐 파일 줄 번호 */
  o?: number;
  n?: number;
}

export interface DiffHunk {
  /** @@ 뒤에 git이 붙여 주는 함수·블록 이름 */
  ctx: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  oldPath?: string;
  status: 'A' | 'M' | 'D' | 'R';
  binary: boolean;
  add: number;
  del: number;
  hunks: DiffHunk[];
  lineCount: number;
}

/** "diff --git a/P b/P" 머리에서 경로 꺼내기(공백이 든 이름도: 두 경로가 같으면 길이로 나눈다) */
function pathFromHeader(rest: string): string {
  const len = (rest.length - 5) / 2;
  if (Number.isInteger(len) && rest.startsWith('a/') && rest.slice(2, 2 + len) === rest.slice(len + 5)) return rest.slice(2, 2 + len);
  const m = rest.match(/^a\/(.+?) b\/(.+)$/);
  return m ? m[2] : rest;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/;

export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let f: DiffFile | undefined;
  let h: DiffHunk | undefined;
  let o = 0;
  let n = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      f = { path: pathFromHeader(line.slice(11)), status: 'M', binary: false, add: 0, del: 0, hunks: [], lineCount: 0 };
      files.push(f);
      h = undefined;
      continue;
    }
    if (!f) continue;
    if (!h) {
      // 파일 머리 줄들
      if (line.startsWith('new file mode')) f.status = 'A';
      else if (line.startsWith('deleted file mode')) f.status = 'D';
      else if (line.startsWith('rename from ')) {
        f.status = 'R';
        f.oldPath = line.slice(12);
      } else if (line.startsWith('rename to ')) f.path = line.slice(10);
      else if (line.startsWith('Binary files ')) f.binary = true;
      else if (line.startsWith('--- ') && line !== '--- /dev/null' && !f.oldPath) {
        const p = line.slice(4).replace(/^a\//, '');
        if (f.status !== 'R' && p !== f.path) f.oldPath = p;
      } else if (line.startsWith('+++ ') && line !== '+++ /dev/null') f.path = line.slice(4).replace(/^b\//, '');
    }
    const m = HUNK.exec(line);
    if (m) {
      o = Number(m[1]);
      n = Number(m[2]);
      h = { ctx: m[3], oldStart: o, newStart: n, lines: [] };
      f.hunks.push(h);
      continue;
    }
    if (!h) continue;
    const t = line[0];
    if (t === '+') {
      h.lines.push({ t, text: line.slice(1), n: n++ });
      f.add++;
    } else if (t === '-') {
      h.lines.push({ t, text: line.slice(1), o: o++ });
      f.del++;
    } else if (t === ' ') h.lines.push({ t, text: line.slice(1), o: o++, n: n++ });
    else if (t === '\\') h.lines.push({ t, text: line.slice(2) });
    else continue;
    f.lineCount++;
  }
  // 이름만 바뀐 파일(--- 줄의 이전 이름이 같으면 지운다)
  for (const x of files) if (x.oldPath === x.path) x.oldPath = undefined;
  return files;
}
