// 입력칸에서 "/"를 눌렀을 때 보일 스킬 목록.
// - Claude: 실행할 때 처음 오는 init 이벤트의 `skills`(플러그인 스킬 포함 정확한 이름)를 저장해 두고,
//   설명은 SKILL.md 앞머리(frontmatter)의 description에서 찾는다. 저장된 게 없으면 스킬 폴더를 훑는다.
// - Codex: ~/.codex/skills(시스템 스킬 포함)와 프로젝트의 .codex/skills·.agents/skills를 훑는다.
// 부를 때는 Claude는 "/이름", Codex는 "$이름".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface SkillInfo {
  name: string;
  description?: string;
  /** user: 내 스킬, project: 이 저장소 스킬, plugin: 플러그인, system: 도구에 들어 있는 스킬 */
  source: 'user' | 'project' | 'plugin' | 'system';
}

const HOME = os.homedir();
const CACHE = path.join(HOME, '.ai-status', 'claude-skills.json');
const TTL = 60_000;

function frontmatter(file: string): { name?: string; description?: string } {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8').slice(0, 6000);
  } catch {
    return {};
  }
  const m = text.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!m) return {};
  const get = (key: string) => {
    const r = m[1].match(new RegExp(`^${key}:\\s*(.*)$`, 'm'));
    if (!r) return undefined;
    let v = r[1].trim();
    // 여러 줄 값(>, |)은 다음 들여쓴 줄들을 붙인다
    if (v === '>' || v === '|' || v === '>-' || v === '|-') {
      const after = m[1].slice(m[1].indexOf(r[0]) + r[0].length).split('\n');
      const lines: string[] = [];
      for (const l of after.slice(1)) {
        if (/^\s+\S/.test(l)) lines.push(l.trim());
        else if (l.trim()) break;
      }
      v = lines.join(' ');
    }
    return v.replace(/^["']|["']$/g, '') || undefined;
  };
  return { name: get('name'), description: get('description') };
}

/** dir/<스킬>/SKILL.md 들을 읽는다 */
function scanDir(dir: string, source: SkillInfo['source'], prefix = ''): SkillInfo[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: SkillInfo[] = [];
  for (const e of entries) {
    if (!e.isDirectory() && !e.isSymbolicLink()) continue;
    const file = path.join(dir, e.name, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    const fm = frontmatter(file);
    out.push({ name: `${prefix}${fm.name ?? e.name}`, description: fm.description, source });
  }
  return out;
}

/** 플러그인 폴더에서 .../<플러그인>/(skills|*-skills)/<스킬>/SKILL.md 를 찾아 "플러그인:스킬" 이름으로 */
function scanPlugins(): SkillInfo[] {
  const root = path.join(HOME, '.claude', 'plugins');
  const out: SkillInfo[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 7) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      if (/skills$/.test(e.name)) {
        const plugin = path.basename(dir);
        for (const s of scanDir(p, 'plugin')) out.push({ ...s, name: `${plugin}:${s.name}` });
      } else if (e.name !== 'node_modules' && !e.name.startsWith('.')) walk(p, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

const memo = new Map<string, { at: number; list: SkillInfo[] }>();
function cached(key: string, make: () => SkillInfo[]): SkillInfo[] {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.list;
  const list = make();
  memo.set(key, { at: Date.now(), list });
  return list;
}

/** Claude 실행의 init 이벤트에서 받은 스킬 이름을 저장한다 */
export function recordClaudeSkills(names: unknown) {
  if (!Array.isArray(names) || !names.length) return;
  try {
    fs.mkdirSync(path.dirname(CACHE), { recursive: true });
    fs.writeFileSync(CACHE, JSON.stringify({ at: Date.now(), skills: names.filter((n) => typeof n === 'string') }));
    memo.clear();
  } catch {
    // 저장 못 해도 폴더 훑기로 대신한다
  }
}

function cachedClaudeNames(): string[] | undefined {
  try {
    return JSON.parse(fs.readFileSync(CACHE, 'utf8')).skills;
  } catch {
    // 저장된 게 없으면 지난 흐름 기록의 init 이벤트에서 한 번 찾아본다
    const dir = path.join(HOME, '.ai-status', 'flows');
    try {
      const logs = fs
        .readdirSync(dir)
        .map((d) => path.join(dir, d, 'claude-implement.jsonl'))
        .filter((f) => fs.existsSync(f))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      for (const f of logs.slice(0, 3)) {
        for (const line of fs.readFileSync(f, 'utf8').split('\n', 40)) {
          if (!line.includes('"subtype":"init"')) continue;
          const ev = JSON.parse(line);
          if (Array.isArray(ev.skills)) {
            recordClaudeSkills(ev.skills);
            return ev.skills;
          }
        }
      }
    } catch {
      // 없으면 폴더 훑기로
    }
    return undefined;
  }
}

export function claudeSkills(cwd: string): SkillInfo[] {
  return cached(`claude:${cwd}`, () => {
    const user = scanDir(path.join(HOME, '.claude', 'skills'), 'user');
    const project = scanDir(path.join(cwd, '.claude', 'skills'), 'project');
    const plugins = scanPlugins();
    const known = new Map<string, SkillInfo>();
    for (const s of [...plugins, ...user, ...project]) known.set(s.name, s);
    // 플러그인 이름 없이도 설명을 찾을 수 있게
    const byShort = new Map<string, SkillInfo>();
    for (const s of known.values()) byShort.set(s.name.split(':').pop()!, s);

    const names = cachedClaudeNames();
    const list: SkillInfo[] = names
      ? names.map((n) => {
          const k = known.get(n) ?? byShort.get(n.split(':').pop()!);
          const source: SkillInfo['source'] = n.includes(':') ? 'plugin' : k?.source ?? 'system';
          return { name: n, description: k?.description, source };
        })
      : [...user, ...plugins];
    // 이 저장소에만 있는 스킬은 저장된 목록에 없을 수 있어 덧붙인다
    for (const p of project) if (!list.some((s) => s.name === p.name)) list.push(p);
    return list;
  });
}

export function codexSkills(cwd: string): SkillInfo[] {
  return cached(`codex:${cwd}`, () => {
    const list = [
      ...scanDir(path.join(cwd, '.codex', 'skills'), 'project'),
      ...scanDir(path.join(cwd, '.agents', 'skills'), 'project'),
      ...scanDir(path.join(HOME, '.codex', 'skills'), 'user'),
      ...scanDir(path.join(HOME, '.agents', 'skills'), 'user'),
      ...scanDir(path.join(HOME, '.codex', 'skills', '.system'), 'system'),
    ];
    const seen = new Set<string>();
    return list.filter((s) => (seen.has(s.name) ? false : (seen.add(s.name), true)));
  });
}
