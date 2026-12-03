// 구독 사용량: 두 도구 모두 내 계정(구독)으로 돌아가므로 계정의 사용 한도를 보여 준다.
// - Claude Code: `claude -p "/usage"` — 모델을 부르지 않는 내장 명령이라 비용이 들지 않는다. 글로 된 결과를 읽는다.
// - Codex: Codex가 세션 기록(rollout)의 token_count 이벤트에 남기는 rate_limits(가장 최근 것).
// - Pulse에서 쓴 양: 채팅 기록의 답변 수·비용(Claude는 API 기준 환산 비용).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Chat } from './chat/engine.js';

export interface Window {
  /** 예: "5시간", "이번 주", "이번 주 · Fable" */
  label: string;
  percent: number;
  /** 초기화 시각(ms). 못 읽으면 없음 */
  resetsAt?: number;
  resetsText?: string;
}

export interface ClaudeUsage {
  ok: boolean;
  windows: Window[];
  /** "Last 24h · 2333 requests · 21 sessions" 같은 요약 줄 */
  summary?: string;
  /** 사용량에 많이 기여한 항목(퍼센트 + 설명). 첫 구간 것 */
  contributors: { percent: number; text: string }[];
  /** 구간별(최근 24시간, 최근 7일 …) 요약과 항목 */
  sections: { summary: string; items: { percent: number; text: string }[] }[];
  plan?: string;
  checkedAt: number;
  error?: string;
}

export interface CodexUsage {
  ok: boolean;
  windows: Window[];
  plan?: string;
  credits?: number;
  /** 이 값을 Codex가 기록한 시각 */
  recordedAt?: number;
  checkedAt: number;
  error?: string;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "Dec 2 at 4:40pm" → 시각(ms). 연도는 지금 기준으로 가장 가까운 미래 */
function parseReset(text: string): number | undefined {
  const m = text.match(/([A-Za-z]{3})[a-z]*\s+(\d{1,2})(?:,?\s*(\d{4}))?\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[1].toLowerCase());
  if (month < 0) return undefined;
  let hour = Number(m[4]) % 12;
  if (m[6].toLowerCase() === 'pm') hour += 12;
  const now = new Date();
  const year = m[3] ? Number(m[3]) : now.getFullYear();
  let d = new Date(year, month, Number(m[2]), hour, Number(m[5] ?? 0));
  if (!m[3] && d.getTime() < now.getTime() - 86_400_000) d = new Date(year + 1, month, Number(m[2]), hour, Number(m[5] ?? 0));
  return d.getTime();
}

export function parseClaudeUsage(text: string): Omit<ClaudeUsage, 'checkedAt'> {
  const windows: Window[] = [];
  const sections: { summary: string; items: { percent: number; text: string }[] }[] = [];
  let summary: string | undefined;
  let plan: string | undefined;
  let inContrib = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (/subscription/i.test(line) && !plan) plan = '구독';
    const w = line.match(/^Current (session|week)(?:\s*\(([^)]+)\))?:\s*(\d+(?:\.\d+)?)%\s*used(?:\s*·\s*resets\s*(.+?))?(?:\s*\(([^)]+)\))?$/i);
    if (w) {
      const scope = w[2] && !/all models/i.test(w[2]) ? ` · ${w[2]}` : '';
      windows.push({
        label: (w[1].toLowerCase() === 'session' ? '5시간' : '이번 주') + scope,
        percent: Number(w[3]),
        resetsText: w[4]?.trim(),
        resetsAt: w[4] ? parseReset(w[4]) : undefined,
      });
      continue;
    }
    if (/what's contributing/i.test(line)) {
      inContrib = true;
      continue;
    }
    if (inContrib) {
      if (/^last\s+\d+/i.test(line)) {
        sections.push({ summary: line, items: [] });
        summary ??= line;
        continue;
      }
      const c = line.match(/^(\d+)%\s+(.+)$/);
      if (c) {
        if (!sections.length) sections.push({ summary: '', items: [] });
        sections[sections.length - 1].items.push({ percent: Number(c[1]), text: c[2] });
      }
    }
  }
  return { ok: windows.length > 0, windows, summary, contributors: sections[0]?.items ?? [], sections, plan };
}

let claudeCache: ClaudeUsage | undefined;
let claudeRunning: Promise<ClaudeUsage> | undefined;

/** Claude 사용량: 60초 동안은 저장된 값을 쓴다(force면 새로) */
export function claudeUsage(force = false): Promise<ClaudeUsage> {
  if (!force && claudeCache && Date.now() - claudeCache.checkedAt < 60_000) return Promise.resolve(claudeCache);
  if (claudeRunning) return claudeRunning;
  const PATH = [path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? ''].join(':');
  claudeRunning = new Promise<ClaudeUsage>((resolve) => {
    const child = execFile(
      'claude',
      // 세션 기록을 남기지 않는다(남기면 몇 분마다 홈 폴더에 /usage만 든 빈 세션이 쌓인다)
      ['-p', '/usage', '--output-format', 'json', '--no-session-persistence'],
      { cwd: os.homedir(), env: { ...process.env, PATH }, timeout: 45_000, maxBuffer: 2_000_000 },
      (err, stdout) => {
        let result: ClaudeUsage;
        try {
          const j = JSON.parse(stdout);
          result = { ...parseClaudeUsage(String(j.result ?? '')), checkedAt: Date.now() };
          if (!result.ok) result.error = String(j.result ?? '').slice(0, 200) || '사용량을 읽지 못했어요';
        } catch {
          result = { ok: false, windows: [], contributors: [], sections: [], checkedAt: Date.now(), error: err ? String(err.message).slice(0, 200) : '사용량을 읽지 못했어요' };
        }
        // 실패하면 직전 값을 남겨 둔다
        claudeCache = result.ok || !claudeCache ? result : { ...claudeCache, error: result.error };
        claudeRunning = undefined;
        resolve(claudeCache);
      },
    );
    child.stdin?.end();
  });
  return claudeRunning;
}

/** Codex: 가장 최근 세션 기록들에서 마지막 rate_limits를 찾는다 */
export function codexUsage(): CodexUsage {
  const root = path.join(os.homedir(), '.codex', 'sessions');
  const files: { p: string; m: number }[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name.endsWith('.jsonl')) files.push({ p, m: fs.statSync(p).mtimeMs });
    }
  };
  // 최근 날짜 폴더만 훑는다(전체를 매번 훑지 않게)
  const now = new Date();
  for (let back = 0; back < 3; back++) {
    const d = new Date(now.getTime() - back * 86_400_000);
    walk(path.join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')), 0);
  }
  if (!files.length) walk(root, 0);
  files.sort((a, b) => b.m - a.m);
  for (const f of files.slice(0, 8)) {
    let text: string;
    try {
      const st = fs.statSync(f.p);
      const fd = fs.openSync(f.p, 'r');
      const len = Math.min(st.size, 1_500_000);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      fs.closeSync(fd);
      text = buf.toString('utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"rate_limits"')) continue;
      try {
        const e = JSON.parse(lines[i]);
        const rl = e.payload?.rate_limits;
        if (!rl) continue;
        const win = (w: any): Window | undefined =>
          w && typeof w.used_percent === 'number'
            ? {
                label: w.window_minutes >= 10_000 ? '이번 주' : w.window_minutes >= 240 ? `${Math.round(w.window_minutes / 60)}시간` : `${w.window_minutes}분`,
                percent: w.used_percent,
                resetsAt: typeof w.resets_at === 'number' ? w.resets_at * 1000 : undefined,
              }
            : undefined;
        const windows = [win(rl.primary), win(rl.secondary)].filter(Boolean) as Window[];
        return {
          ok: windows.length > 0,
          windows: windows.sort((a, b) => (a.label === '이번 주' ? 1 : 0) - (b.label === '이번 주' ? 1 : 0)),
          plan: rl.plan_type,
          credits: rl.credits?.unlimited ? Infinity : rl.credits?.balance ? Number(rl.credits.balance) : undefined,
          recordedAt: e.timestamp ? Date.parse(e.timestamp) : f.m,
          checkedAt: Date.now(),
        };
      } catch {
        // 깨진 줄은 넘어간다
      }
    }
  }
  return { ok: false, windows: [], checkedAt: Date.now(), error: '최근 Codex 사용 기록이 없어요. Codex를 한 번 쓰면 나타나요.' };
}

/** Pulse 채팅에서 쓴 양: 오늘·7일 답변 수와 Claude 비용(API 기준 환산) */
export function pulseSpend(chats: Chat[]) {
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const weekStart = dayStart.getTime() - 6 * 86_400_000;
  const out = {
    today: { claude: { turns: 0, cost: 0 }, codex: { turns: 0, cost: 0 } },
    week: { claude: { turns: 0, cost: 0 }, codex: { turns: 0, cost: 0 } },
    /** 최근 7일 날짜별 답변 수 */
    days: Array.from({ length: 7 }, (_, i) => ({ at: weekStart + i * 86_400_000, claude: 0, codex: 0 })),
  };
  for (const c of chats) {
    for (const it of c.items) {
      if (it.kind !== 'agent' || it.imported || !it.agent || it.at < weekStart) continue;
      const a = it.agent;
      out.week[a].turns++;
      out.week[a].cost += it.costUsd ?? 0;
      if (it.at >= dayStart.getTime()) {
        out.today[a].turns++;
        out.today[a].cost += it.costUsd ?? 0;
      }
      const idx = Math.floor((it.at - weekStart) / 86_400_000);
      if (out.days[idx]) out.days[idx][a]++;
    }
  }
  return out;
}
