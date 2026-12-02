import path from 'node:path';

const oneLine = (s: string, max = 120) => {
  const t = s
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // 마크다운 링크는 글자만
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1') // 마크다운 제목 기호
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

const base = (p: unknown) => (typeof p === 'string' ? path.basename(p) : '');

/** Claude Code tool_use 한 건을 "도구  인자" 한 줄로 */
export function describeClaudeTool(name: string, input: Record<string, unknown> | undefined): string {
  const i = input ?? {};
  const short = name.startsWith('mcp__') ? name.split('__').slice(2).join('__') || name : name;
  let arg = '';
  switch (name) {
    case 'Bash':
      arg = String(i.command ?? '');
      break;
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'NotebookEdit':
      arg = base(i.file_path ?? i.notebook_path);
      break;
    case 'Grep':
    case 'Glob':
      arg = String(i.pattern ?? '');
      break;
    case 'Agent':
    case 'Task':
      arg = String(i.description ?? '');
      break;
    case 'WebFetch':
      arg = String(i.url ?? '');
      break;
    case 'WebSearch':
      arg = String(i.query ?? '');
      break;
    case 'Skill':
      arg = String(i.skill ?? '');
      break;
    default:
      arg = '';
  }
  return arg ? `${short}  ${oneLine(arg)}` : short;
}

/** Codex 도구 호출 한 건을 한 줄로 */
export function describeCodexTool(name: string, raw: unknown): string {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '');
  // exec(JS 오케스트레이션) 안의 첫 셸 명령을 뽑는다
  const cmd =
    text.match(/\bcmd\s*:\s*"((?:[^"\\]|\\.)*)"/) ??
    text.match(/\bcmd\s*:\s*'((?:[^'\\]|\\.)*)'/) ??
    text.match(/\bcmd\s*:\s*`((?:[^`\\]|\\.)*)`/) ??
    text.match(/"cmd"\s*:\s*"((?:[^"\\]|\\.)*)"/) ??
    text.match(/"command"\s*:\s*\[?\s*"((?:[^"\\]|\\.)*)"/);
  if (cmd) return `${name}  ${oneLine(cmd[1].replace(/\\"/g, '"').replace(/\\n/g, ' '))}`;
  const file = text.match(/\*\*\* (?:Update|Add|Delete) File: (.+)/);
  if (file) return `${name}  ${base(file[1].trim())}`;
  const p = text.match(/"(?:path|file_path)"\s*:\s*"([^"]+)"/);
  if (p) return `${name}  ${base(p[1])}`;
  return name;
}

export const summarize = oneLine;

const FILLER = /^(좋습니다|네|넵|알겠습니다|물론입니다|확인했습니다|정리하면|요약하면|결론부터|결과|요약)[.,!:]?$/;
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** 마크다운 꾸밈을 벗긴 한 줄 */
function plain(line: string): string {
  return line
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 최종 답변에서 한 줄 요약을 뽑는다.
 * 답변은 보통 첫 문장에 결론을 쓰므로, 제목·목록 기호·표·코드 블록과
 * "좋습니다." 같은 군말을 건너뛰고 처음 나오는 제대로 된 문장을 쓴다.
 */
export function headline(text: string | undefined, max = 90): string | undefined {
  if (!text) return undefined;
  const body = text.replace(/```[\s\S]*?```/g, '\n');
  const lines = body
    .split(/\n+/)
    .map((l) => l.replace(/^\s*(#{1,6}\s+|[-*•]\s+|\d+[.)]\s+|>\s*)/, '').trim())
    .filter((l) => l && !l.startsWith('|'));
  for (const line of lines) {
    for (const raw of plain(line).split(/(?<=[.!?。])\s+/)) {
      const s = raw.trim();
      if (s.length < 8 || FILLER.test(s) || s.endsWith(':')) continue;
      return clip(s, max);
    }
  }
  return lines[0] ? clip(plain(lines[0]), max) : undefined;
}

/** 사용자가 내린 명령을 표시용으로: 인용(>) 줄은 건너뛰고 앞 줄들을 이어 max자까지(화면에서 두 줄 정도) */
export function promptLine(text: string | undefined, max = 140): string | undefined {
  if (!text) return undefined;
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  // 인용(>)으로 시작하는 줄은 붙여 넣은 내용인 경우가 많아, 다른 줄이 있으면 그 줄들을 쓴다
  const own = lines.filter((l) => !l.startsWith('>'));
  const use = own.length ? own : lines.map((l) => l.replace(/^>\s*/, ''));
  const joined = plain(use.join(' '));
  return joined ? clip(joined, max) : undefined;
}

const ACK = /^(응|ㅇㅇ|ㅇㅋ|ㅇㅇㅇ|넵|네|예|좋아|좋습니다|오케이|오키|ok|okay|ㄱㄱ|고고|진행|계속|그래|그렇게|확인|맞아|해줘|해봐|부탁)/i;

/** "응, 진행해", "ㅇㅇ", "둘다 고쳐서 올려줘"처럼 앞 명령에 기대는 짧은 대답인지 */
export function isShortReply(text: string): boolean {
  const first = text.trim().split('\n')[0] ?? '';
  const compact = first.replace(/\s+/g, '');
  const lines = text.trim().split('\n').filter((l) => l.trim()).length;
  // 동의·진행 표현으로 시작하거나 아주 짧을 때만("Open으로 바꿔줘"처럼 짧아도 완결된 명령은 그대로 둔다)
  return lines <= 1 && (compact.length <= 6 || (compact.length <= 20 && ACK.test(first.trim())));
}

export interface Command {
  /** 화면에 보일 명령(짧은 대답이면 그 전의 원래 명령) */
  prompt?: string;
  /** 원래 명령 뒤에 붙인 짧은 대답 */
  reply?: string;
  /** 마우스를 올렸을 때 보일 전체 명령 */
  full?: string;
}

/** 최근 프롬프트들(오래된 것 → 최근)에서 실제 명령을 고른다 */
export function pickCommand(prompts: string[]): Command {
  if (!prompts.length) return {};
  const last = prompts[prompts.length - 1];
  if (isShortReply(last)) {
    for (let i = prompts.length - 2; i >= 0; i--) {
      if (isShortReply(prompts[i])) continue;
      return {
        prompt: promptLine(prompts[i]),
        reply: promptLine(last, 40),
        full: clip(`${prompts[i].trim()}\n\n→ ${last.trim()}`, 1500),
      };
    }
  }
  return { prompt: promptLine(last), full: clip(last.trim(), 1500) };
}
