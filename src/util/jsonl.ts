import fs from 'node:fs';

const NL = 0x0a;

function parseLines(buf: Buffer): unknown[] {
  const out: unknown[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== NL) continue;
    if (i > start) {
      try {
        out.push(JSON.parse(buf.subarray(start, i).toString('utf8')));
      } catch {
        // 깨진 줄은 무시한다
      }
    }
    start = i + 1;
  }
  return out;
}

/**
 * 커지는 jsonl 파일을 따라 읽는다.
 * 처음에는 끝부분(initialTailBytes)만 읽고, 이후에는 새로 붙은 바이트만 읽는다.
 */
export class JsonlFollower {
  private offset = -1;
  private ino = -1;
  private partial: Buffer = Buffer.alloc(0);
  mtimeMs = 0;
  size = 0;

  constructor(
    readonly path: string,
    private readonly initialTailBytes: number,
  ) {}

  read(): unknown[] {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.path);
    } catch {
      return [];
    }
    this.mtimeMs = st.mtimeMs;
    this.size = st.size;

    let skipFirstLine = false;
    if (this.offset < 0 || st.ino !== this.ino || st.size < this.offset) {
      // 첫 읽기 또는 파일이 교체·축소됨
      this.ino = st.ino;
      this.partial = Buffer.alloc(0);
      this.offset = Math.max(0, st.size - this.initialTailBytes);
      skipFirstLine = this.offset > 0;
    }
    if (st.size === this.offset) return [];

    const len = st.size - this.offset;
    const chunk = Buffer.alloc(len);
    const fd = fs.openSync(this.path, 'r');
    try {
      fs.readSync(fd, chunk, 0, len, this.offset);
    } finally {
      fs.closeSync(fd);
    }
    this.offset = st.size;

    let buf = this.partial.length ? Buffer.concat([this.partial, chunk]) : chunk;
    if (skipFirstLine) {
      const nl = buf.indexOf(NL);
      buf = nl < 0 ? Buffer.alloc(0) : buf.subarray(nl + 1);
    }
    const lastNl = buf.lastIndexOf(NL);
    if (lastNl < 0) {
      this.partial = Buffer.from(buf);
      return [];
    }
    this.partial = Buffer.from(buf.subarray(lastNl + 1));
    return parseLines(buf.subarray(0, lastNl + 1));
  }
}

/** 파일 첫 줄만 JSON으로 읽는다(첫 줄이 매우 길 수 있어 조각 단위로 읽음). */
export function readFirstJsonLine(path: string, maxBytes = 4 * 1024 * 1024): unknown | undefined {
  let fd: number;
  try {
    fd = fs.openSync(path, 'r');
  } catch {
    return undefined;
  }
  try {
    const parts: Buffer[] = [];
    let pos = 0;
    const step = 64 * 1024;
    while (pos < maxBytes) {
      const b = Buffer.alloc(step);
      const n = fs.readSync(fd, b, 0, step, pos);
      if (n <= 0) break;
      const nl = b.subarray(0, n).indexOf(NL);
      if (nl >= 0) {
        parts.push(b.subarray(0, nl));
        return JSON.parse(Buffer.concat(parts).toString('utf8'));
      }
      parts.push(b.subarray(0, n));
      pos += n;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** 파일 전체를 줄 단위로 읽어 조건에 맞는 마지막 값을 돌려준다(한 번만 쓰는 보조 탐색용) */
export function findLast<T>(path: string, pick: (rec: Record<string, any>) => T | undefined): T | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  let found: T | undefined;
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const v = pick(JSON.parse(line));
      if (v !== undefined) found = v;
    } catch {
      // 깨진 줄 무시
    }
  }
  return found;
}

/** 파일 전체에서 조건에 맞는 값을 순서대로 모두 모은다(한 번만 쓰는 보조 탐색용) */
export function findAll<T>(path: string, pick: (rec: Record<string, any>) => T | undefined): T[] {
  const out: T[] = [];
  findLast(path, (rec) => {
    const v = pick(rec);
    if (v !== undefined) out.push(v);
    return undefined;
  });
  return out;
}

export function toMs(ts: unknown): number | undefined {
  if (typeof ts === 'number') return ts < 1e12 ? ts * 1000 : ts;
  if (typeof ts === 'string') {
    const n = Date.parse(ts);
    return Number.isNaN(n) ? undefined : n;
  }
  return undefined;
}
