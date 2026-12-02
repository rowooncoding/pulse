// 다른 앱(Claude 데스크톱·CLI, Codex 앱·CLI)에서 시작한 세션의 지난 대화를 채팅 항목으로 바꾼다.
// 사용자가 입력한 말과 에이전트의 글 답변만 가져오고, 도구 사용은 한 줄 이름으로 줄인다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { userText } from '../adapters/claude.js';
import { codexUserText } from '../adapters/codex.js';
import { describeClaudeTool } from '../util/describe.js';
import { findAll, toMs } from '../util/jsonl.js';
import type { AgentName, ChatItem } from './engine.js';

const MAX_ITEMS = 60;
const rid = () => crypto.randomBytes(4).toString('hex');

function claudeTranscript(id: string, cwd: string): string | undefined {
  const root = path.join(os.homedir(), '.claude', 'projects');
  const guess = path.join(root, cwd.replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`);
  if (fs.existsSync(guess)) return guess;
  try {
    for (const d of fs.readdirSync(root)) {
      const p = path.join(root, d, `${id}.jsonl`);
      if (fs.existsSync(p)) return p;
    }
  } catch {
    // 없으면 기록 없이 시작
  }
  return undefined;
}

export function codexRollout(id: string): string | undefined {
  const found: { p: string; m: number }[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.includes(id) && e.name.endsWith('.jsonl')) found.push({ p, m: fs.statSync(p).mtimeMs });
    }
  };
  walk(path.join(os.homedir(), '.codex', 'sessions'));
  return found.sort((a, b) => b.m - a.m)[0]?.p;
}

/** Codex는 첨부가 있으면 "# Files mentioned by the user … ## My request:" 형식으로 감싼다. 실제 요청만 남긴다 */
function codexRequest(text: string): string {
  const m = text.match(/##\s*My request(?: for Codex)?:\s*([\s\S]*)$/);
  return m ? m[1].trim() : text;
}

type Rec = { kind: 'user'; text: string; at: number } | { kind: 'text'; text: string; at: number } | { kind: 'tool'; label: string; at: number };

export function importHistory(tool: AgentName, id: string, cwd: string): ChatItem[] {
  const file = tool === 'claude' ? claudeTranscript(id, cwd) : codexRollout(id);
  if (!file) return [];
  const recs: Rec[] =
    tool === 'claude'
      ? findAll<Rec[]>(file, (r) => {
          const at = toMs(r.timestamp) ?? 0;
          const u = userText(r);
          if (u) return [{ kind: 'user', text: u, at }];
          if (r.type !== 'assistant' || r.isSidechain) return undefined;
          const out: Rec[] = [];
          for (const b of r.message?.content ?? []) {
            if (b.type === 'text' && b.text?.trim()) out.push({ kind: 'text', text: b.text, at });
            else if (b.type === 'tool_use') out.push({ kind: 'tool', label: describeClaudeTool(b.name, b.input), at });
          }
          return out.length ? out : undefined;
        }).flat()
      : findAll<Rec>(file, (r) => {
          const at = toMs(r.timestamp) ?? 0;
          const u = codexUserText(r);
          if (u) return { kind: 'user', text: codexRequest(u), at };
          const p = r.payload;
          if (r.type === 'event_msg' && p?.type === 'task_complete' && typeof p.last_agent_message === 'string') {
            return { kind: 'text', text: p.last_agent_message, at };
          }
          return undefined;
        });

  // 연속된 에이전트 글·도구는 답변 하나로 묶는다
  const items: ChatItem[] = [];
  for (const r of recs) {
    if (r.kind === 'user') {
      items.push({ id: rid(), kind: 'user', at: r.at, agent: tool, text: r.text, imported: true });
      continue;
    }
    let last = items[items.length - 1];
    if (!last || last.kind !== 'agent') {
      last = { id: rid(), kind: 'agent', at: r.at, agent: tool, parts: [], status: 'done', imported: true };
      items.push(last);
    }
    last.parts!.push(r.kind === 'text' ? { type: 'text', text: r.text } : { type: 'tool', label: r.label });
  }
  return items.slice(-MAX_ITEMS);
}
