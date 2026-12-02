// Claude 데스크톱 앱이 세션마다 남기는 기록(~/Library/Application Support/Claude/claude-code-sessions/<계정>/<조직>/local_*.json)에서
// 부모·자식 관계(spawnedFrom)와 제목을 읽는다. 앱 내부 파일이라 공개 형식이 아니다:
// 읽기만 하고, 형식이 바뀌어 못 읽으면 관계 없이(지금처럼 나란히) 보이게 조용히 넘어간다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
/** 파일 목록은 이 간격으로만 다시 훑는다(1.5초마다 수백 개를 훑지 않게) */
const RESCAN_MS = 5000;

export interface DesktopSession {
  /** local_… */
  id: string;
  title?: string;
  /** 부모 세션 local_… */
  parent?: string;
  cliSessionId?: string;
  archived?: boolean;
}

export class ClaudeDesktopIndex {
  private files = new Map<string, { mtimeMs: number; rec?: DesktopSession }>();
  private scannedAt = 0;
  private byId = new Map<string, DesktopSession>();

  private rescan() {
    const seen = new Set<string>();
    let accounts: string[] = [];
    try {
      accounts = fs.readdirSync(ROOT);
    } catch {
      this.byId.clear();
      return;
    }
    for (const a of accounts) {
      let orgs: string[] = [];
      try {
        orgs = fs.readdirSync(path.join(ROOT, a));
      } catch {
        continue;
      }
      for (const o of orgs) {
        const dir = path.join(ROOT, a, o);
        let names: string[] = [];
        try {
          names = fs.readdirSync(dir);
        } catch {
          continue;
        }
        for (const n of names) {
          if (!n.startsWith('local_') || !n.endsWith('.json')) continue;
          const file = path.join(dir, n);
          seen.add(file);
          let st: fs.Stats;
          try {
            st = fs.statSync(file);
          } catch {
            continue;
          }
          const prev = this.files.get(file);
          if (prev && prev.mtimeMs === st.mtimeMs) continue;
          let rec: DesktopSession | undefined;
          try {
            const j = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (typeof j.sessionId === 'string') {
              rec = {
                id: j.sessionId,
                title: typeof j.title === 'string' ? j.title : undefined,
                parent: typeof j.spawnedFrom?.sessionId === 'string' ? j.spawnedFrom.sessionId : undefined,
                cliSessionId: typeof j.cliSessionId === 'string' ? j.cliSessionId : undefined,
                archived: j.isArchived === true,
              };
            }
          } catch {
            // 쓰는 중이거나 형식이 다르면 넘어간다
          }
          this.files.set(file, { mtimeMs: st.mtimeMs, rec });
        }
      }
    }
    for (const f of [...this.files.keys()]) if (!seen.has(f)) this.files.delete(f);
    this.byId.clear();
    for (const { rec } of this.files.values()) if (rec) this.byId.set(rec.id, rec);
  }

  get(id: string | undefined): DesktopSession | undefined {
    if (!id) return undefined;
    if (Date.now() - this.scannedAt > RESCAN_MS) {
      this.scannedAt = Date.now();
      this.rescan();
    }
    return this.byId.get(id);
  }
}
