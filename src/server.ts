// ai-status serve: 메뉴바 앱이 띄우는 백엔드.
// - 표준 출력: 지금까지의 watch와 같은 스냅샷 JSON 한 줄(메뉴바·알림용) + 앱에 보낼 동작({"action": …})
// - 127.0.0.1:<포트> HTTP: 채팅 화면(web/dist)과 API, 실시간 이벤트(SSE)
// 보안: 다른 웹사이트가 이 서버로 요청을 보내 에이전트를 움직이지 못하게
//   1) 127.0.0.1에만 열고 Host 헤더를 확인하고(DNS 재바인딩 방지)
//   2) 모든 API는 앱이 만든 무작위 토큰(x-ai-status-token 헤더, SSE는 ?t=)이 있어야 하고
//   3) Origin 헤더가 있으면 자기 주소인지 확인한다.
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChatManager, SCRATCH, type AgentName, type HandoffMode, type Permission } from './chat/engine.js';
import { discardFlow, flowSummaries, updateFlow } from './flow/review-flow.js';
import { runCliInGhostty } from './open.js';
import { recentRepos, rememberFolder } from './repos.js';
import { claudeSkills, codexSkills } from './chat/skills.js';
import { modelOptions } from './chat/models.js';
import { claudeUsage, codexUsage, pulseSpend } from './usage.js';
import { ATTACH_DIR, MAX_FILE, MAX_UPLOAD, attachmentMime, attachmentPath, checkFiles, checkFolders, checkImages, folderInfo, importPaths, isImageMime, saveAttachment, saveFile } from './chat/attachments.js';
import { Store, conflicts, isVisible } from './store.js';

const WEB_DIR = fileURLToPath(new URL('../web/dist/', import.meta.url));
const CLI = fileURLToPath(new URL('./cli.js', import.meta.url));

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

const AGENTS = new Set(['claude', 'codex']);
const flag = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
const chrome = (body: any): boolean | undefined => (typeof body.chrome === 'boolean' ? body.chrome : undefined);
/** 모델 이름: 별칭·모델 ID만(명령 인자로 넘기므로 글자를 제한한다). 빈 문자열은 '기본' */
const model = (body: any): string | undefined =>
  typeof body.model === 'string' && /^[A-Za-z0-9._:-]{0,64}$/.test(body.model) ? body.model : undefined;
const PERMS = new Set(['read', 'edit', 'full']);

export function serve(opts: { port: number; token: string }) {
  process.stdout.on('error', () => process.exit(0));
  const store = new Store({ ai: true });
  const chats = new ChatManager();
  const clients = new Set<http.ServerResponse>();

  // ── 상태 스냅샷 ──
  let lastState = '';
  const state = () => {
    const all = store.collect();
    const sessions = all.filter((s) => isVisible(s) && !s.cwd.includes('/.ai-status/worktrees/'));
    const flows = flowSummaries();
    const repos = recentRepos([
      ...all.map((s) => ({ cwd: s.cwd, at: s.lastActivityAt })),
      ...flows.map((f) => ({ cwd: f.repo, at: f.startedAt })),
      ...chats.list().map((c) => ({ cwd: c.cwd, at: c.updatedAt })),
    ]);
    // 채팅으로 이어받은 세션 표시용
    const linked: Record<string, string> = {};
    for (const s of sessions) {
      const c = chats.findBySource(s.tool, s.id);
      if (c) linked[s.key] = c.id;
    }
    return { at: Date.now(), sessions, conflicts: conflicts(all), ai: store.aiStatus, flows, repos, linked };
  };

  const broadcast = (event: string, data: unknown) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(msg);
  };

  const tick = () => {
    const s = state();
    // 메뉴바 앱(표준 입력·출력)
    process.stdout.write(`${JSON.stringify(s)}\n`);
    const { at: _at, ...rest } = s;
    const key = JSON.stringify(rest);
    if (key !== lastState) {
      lastState = key;
      broadcast('state', s);
    }
  };
  tick();
  const timer = setInterval(tick, 1500);

  chats.on('item', (e) => broadcast('item', e));
  let listTimer: NodeJS.Timeout | undefined;
  chats.on('list', () => {
    if (listTimer) return;
    listTimer = setTimeout(() => {
      listTimer = undefined;
      broadcast('chats', chats.list());
    }, 150);
  });
  // 채팅 답변이 끝나면 앱이 알림을 보내게 한다
  chats.on('turnEnd', ({ chatId, item }) => {
    const c = chats.get(chatId);
    if (!c || c.side) return; // 사이드 채팅은 알리지 않는다
    process.stdout.write(`${JSON.stringify({ action: 'chatDone', chatId, title: c.title, agent: item.agent, status: item.status })}\n`);
  });

  // ── 표준 입력: 메뉴바 앱 명령(기존 watch와 같음) ──
  let inbuf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    inbuf += chunk;
    let nl: number;
    while ((nl = inbuf.indexOf('\n')) >= 0) {
      const line = inbuf.slice(0, nl).trim();
      inbuf = inbuf.slice(nl + 1);
      const [cmd, key] = line.split(/\s+/, 2);
      if (cmd === 'ack' && key) store.ack(key);
      else if (cmd === 'flow-hide' && key) updateFlow(key, { hidden: true });
      else if (cmd === 'ackall') store.ack(...store.collect().filter((s) => s.state === 'done').map((s) => s.key));
      else continue;
      tick();
    }
  });
  process.stdin.on('end', () => {
    clearInterval(timer);
    for (const c of chats.list()) if (c.running) chats.stop(c.id);
    process.exit(0);
  });

  // ── HTTP ──
  const allowedHosts = new Set([`127.0.0.1:${opts.port}`, `localhost:${opts.port}`]);
  const tokenOk = (given: string | undefined) => {
    if (!given) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(opts.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  const json = (res: http.ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  /** 본문을 그대로 읽는다(사진 올리기). max를 넘으면 오류 */
  const readRaw = (req: http.IncomingMessage, max: number): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      let size = 0;
      const parts: Buffer[] = [];
      req.on('data', (d: Buffer) => {
        size += d.length;
        if (size > max) {
          reject(new Error(`사진이 너무 커요(최대 ${Math.round(max / 1024 / 1024)}MB)`));
          req.destroy();
        } else parts.push(d);
      });
      req.on('end', () => resolve(Buffer.concat(parts)));
      req.on('error', reject);
    });

  const readBody = (req: http.IncomingMessage): Promise<any> =>
    new Promise((resolve, reject) => {
      let size = 0;
      const parts: Buffer[] = [];
      req.on('data', (d: Buffer) => {
        size += d.length;
        if (size > 1_000_000) {
          reject(new Error('요청이 너무 커요'));
          req.destroy();
        } else parts.push(d);
      });
      req.on('end', () => {
        try {
          resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {});
        } catch {
          reject(new Error('JSON 형식이 아니에요'));
        }
      });
    });

  const knownPaths = () => {
    const s = state();
    return new Set([
      ...s.repos.map((r) => r.path),
      ...s.flows.map((f) => f.worktree),
      ...chats.list().map((c) => c.cwd),
      ...s.sessions.map((x) => x.cwd),
      // 대화에 연결한 폴더(Finder에서 열기)
      ...chats.linkedFolders(),
    ]);
  };

  const serveStatic = (res: http.ServerResponse, urlPath: string) => {
    const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath.slice(1));
    const file = path.resolve(WEB_DIR, rel);
    if (!file.startsWith(WEB_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      // 화면 라우팅은 모두 index.html로
      const index = path.join(WEB_DIR, 'index.html');
      if (!fs.existsSync(index)) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('채팅 화면이 빌드되지 않았어요: pnpm build:web');
        return;
      }
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
      res.end(fs.readFileSync(index));
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(fs.readFileSync(file));
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHosts.has(req.headers.host ?? '')) {
        res.writeHead(403).end();
        return;
      }
      const origin = req.headers.origin;
      if (origin && origin !== `http://127.0.0.1:${opts.port}` && origin !== `http://localhost:${opts.port}`) {
        res.writeHead(403).end();
        return;
      }
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${opts.port}`);
      const p = url.pathname;
      if (!p.startsWith('/api/')) {
        serveStatic(res, p);
        return;
      }

      // 대화에 붙인 사진 보기: <img>는 헤더를 못 붙여서 토큰을 주소로 받는다
      const am = p.match(/^\/api\/attachments\/([^/]+)$/);
      if (req.method === 'GET' && am) {
        if (!tokenOk(url.searchParams.get('t') ?? undefined)) {
          res.writeHead(401).end();
          return;
        }
        const file = attachmentPath(am[1]);
        if (!file) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { 'content-type': attachmentMime(am[1]), 'cache-control': 'private, max-age=31536000, immutable' });
        fs.createReadStream(file).pipe(res);
        return;
      }

      // 실시간 이벤트(SSE): EventSource는 헤더를 못 붙여서 토큰을 주소로 받는다
      if (p === '/api/events') {
        if (!tokenOk(url.searchParams.get('t') ?? undefined)) {
          res.writeHead(401).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(`event: state\ndata: ${JSON.stringify(state())}\n\n`);
        res.write(`event: chats\ndata: ${JSON.stringify(chats.list())}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
        req.on('close', () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }

      if (!tokenOk(req.headers['x-ai-status-token'] as string | undefined)) {
        json(res, 401, { error: '토큰이 없거나 틀려요' });
        return;
      }

      const m = p.match(/^\/api\/chats\/([A-Za-z0-9]+)(?:\/(\w+))?$/);
      if (req.method === 'GET' && p === '/api/state') return json(res, 200, { ...state(), chats: chats.list() });
      if (req.method === 'GET' && p === '/api/models') return json(res, 200, modelOptions());
      if (req.method === 'GET' && p === '/api/usage') {
        const claude = await claudeUsage(url.searchParams.get('refresh') === '1');
        return json(res, 200, { claude, codex: codexUsage(), pulse: pulseSpend(chats.all()) });
      }
      if (req.method === 'GET' && p === '/api/skills') {
        // 폴더 없이 시작하는 채팅은 저장소 스킬이 없으니 홈 기준(내 스킬만)으로
        const rawCwd = url.searchParams.get('cwd') ?? '';
        const cwd = rawCwd === SCRATCH ? os.homedir() : rawCwd;
        const agent = url.searchParams.get('agent');
        if (!cwd || !fs.existsSync(cwd)) return json(res, 400, { error: '폴더를 찾지 못했어요' });
        return json(res, 200, agent === 'codex' ? codexSkills(cwd) : claudeSkills(cwd));
      }
      if (req.method === 'GET' && m && !m[2]) {
        const c = chats.get(m[1]);
        return c ? json(res, 200, { ...c, running: chats.isRunning(c.id) }) : json(res, 404, { error: '대화를 찾지 못했어요' });
      }
      if (req.method === 'GET' && m && m[2] === 'git') {
        if (!chats.get(m[1])) return json(res, 404, { error: '대화를 찾지 못했어요' });
        return json(res, 200, await chats.gitStatus(m[1]));
      }
      if (req.method === 'DELETE' && m && !m[2]) {
        chats.remove(m[1], url.searchParams.get('worktree') === '1');
        return json(res, 200, { ok: true });
      }
      if (req.method !== 'POST') return json(res, 405, { error: '지원하지 않는 요청' });

      // 사진 올리기: JSON이 아니라 사진 파일 그대로(content-type: image/…) 받는다
      if (p === '/api/attachments') {
        const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim();
        if (!isImageMime(mime)) return json(res, 400, { error: 'PNG·JPEG·GIF·WebP 사진만 넣을 수 있어요' });
        const buf = await readRaw(req, MAX_UPLOAD);
        if (!buf.length) return json(res, 400, { error: '빈 사진이에요' });
        return json(res, 200, { id: saveAttachment(buf, mime) });
      }
      // 파일 올리기: 파일 그대로 받고 원래 이름은 주소(?name=)로 받는다
      if (p === '/api/files') {
        const name = String(url.searchParams.get('name') ?? '').trim();
        const buf = await readRaw(req, MAX_FILE);
        if (!buf.length) return json(res, 400, { error: '빈 파일이에요(폴더는 넣을 수 없어요)' });
        return json(res, 200, saveFile(buf, name));
      }

      const body = await readBody(req);
      // 메뉴바 앱이 알려 준 경로(끌어다 놓기·고르기)를 첨부로: 폴더는 연결, 사진·파일은 복사
      if (p === '/api/import-paths') return json(res, 200, { items: importPaths(body.paths) });
      // 작업 공간으로 쓸 폴더를 고르면 목록에 올려 둔다
      if (p === '/api/workspaces') {
        const f = folderInfo(String(body.path ?? ''));
        rememberFolder(f.path);
        return json(res, 200, f);
      }
      const agent = body.agent as AgentName;
      const permission = (body.permission ?? 'edit') as Permission;
      if (body.agent !== undefined && !AGENTS.has(agent)) return json(res, 400, { error: '에이전트는 claude 또는 codex' });
      if (!PERMS.has(permission)) return json(res, 400, { error: '권한은 read, edit, full 중 하나' });

      if (p === '/api/chats') {
        const cwd = String(body.cwd ?? '');
        const text = String(body.text ?? '').trim();
        const images = checkImages(body.images);
        const files = checkFiles(body.files).map((f) => f.id);
        const folders = checkFolders(body.folders);
        if (!text && !images.length && !files.length && !folders.length) return json(res, 400, { error: '보낼 말을 입력해 주세요' });
        if (cwd !== SCRATCH && (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory())) return json(res, 400, { error: '작업 폴더를 찾지 못했어요' });
        const c = chats.create({ cwd, agent, permission, text, images, files, folders, worktree: body.worktree === true, model: model(body), chrome: chrome(body), viaApp: flag(body.viaApp) });
        return json(res, 200, { id: c.id });
      }
      if (m && m[2] === 'send') {
        const text = String(body.text ?? '').trim();
        const images = checkImages(body.images);
        const files = checkFiles(body.files).map((f) => f.id);
        const folders = checkFolders(body.folders);
        if (!text && !images.length && !files.length && !folders.length) return json(res, 400, { error: '보낼 말을 입력해 주세요' });
        // mode: now(Enter) = 답변 중이면 끼워 넣기·멈추고 보내기, queue(⌘Enter) = 답변이 끝나면 보내기
        const o = { agent, text, permission, images, files, folders, model: model(body), chrome: chrome(body), viaApp: flag(body.viaApp) };
        if (body.mode === 'queue') chats.enqueue(m[1], o);
        else chats.sendNow(m[1], o);
        return json(res, 200, { ok: true });
      }
      if (m && m[2] === 'unqueue') {
        chats.unqueue(m[1], String(body.qid ?? ''), body.send === true);
        return json(res, 200, { ok: true });
      }
      if (m && m[2] === 'side') {
        const text = String(body.text ?? '').trim();
        if (!text) return json(res, 400, { error: '물어볼 말을 입력해 주세요' });
        const c = chats.side(m[1], { agent, text, model: model(body), fresh: body.fresh === true });
        return json(res, 200, { id: c.id });
      }
      if (m && m[2] === 'openapp') {
        await chats.openInApp(m[1], body.agent === 'codex' ? 'codex' : 'claude');
        return json(res, 200, { ok: true });
      }
      if (m && m[2] === 'sidereset') {
        chats.sideReset(m[1]);
        return json(res, 200, { ok: true });
      }
      if (m && m[2] === 'handoff') {
        const to = body.to as AgentName;
        const mode = body.mode as HandoffMode;
        if (!AGENTS.has(to) || !['review', 'continue'].includes(mode)) return json(res, 400, { error: '넘길 대상과 방식을 확인해 주세요' });
        chats.handoff(m[1], { to, mode, note: body.note, permission, model: model(body), chrome: chrome(body), viaApp: flag(body.viaApp) });
        return json(res, 200, { ok: true });
      }
      if (m && m[2] === 'spawn') {
        const text = String(body.text ?? '').trim();
        if (!text) return json(res, 400, { error: '하위 대화에 맡길 일을 적어 주세요' });
        const c = chats.spawnChild(m[1], { agent, text, permission, worktree: body.worktree === true, model: model(body), chrome: chrome(body) });
        return json(res, 200, { id: c.id });
      }
      if (m && m[2] === 'stop') {
        chats.stop(m[1]);
        return json(res, 200, { ok: true });
      }
      if (m && m[2] === 'archive') {
        chats.archive(m[1], body.archived !== false);
        return json(res, 200, { ok: true });
      }
      if (m && m[2] === 'retitle') {
        const title = await chats.retitle(m[1]);
        return json(res, 200, { ok: true, title });
      }
      if (m && m[2] === 'rename') {
        chats.rename(m[1], String(body.title ?? ''));
        return json(res, 200, { ok: true });
      }
      if (p === '/api/archive/purge') {
        const removed = chats.purgeArchived(body.withFiles === true);
        return json(res, 200, { removed });
      }
      if (p === '/api/sessions/open') {
        const s = store.collect().find((x) => x.tool === body.tool && x.id === body.id);
        if (!s) return json(res, 404, { error: '세션을 찾지 못했어요' });
        const c = chats.importSession({ tool: s.tool, id: s.id, cwd: s.cwd, title: s.title });
        return json(res, 200, { id: c.id, running: s.state === 'running' || s.state === 'waiting' });
      }
      if (p === '/api/sessions/ack') {
        store.ack(String(body.key ?? ''));
        tick();
        return json(res, 200, { ok: true });
      }
      if (p === '/api/sessions/focus') {
        // 원래 앱(Claude·Codex·Ghostty)으로 이동은 메뉴바 앱이 한다
        process.stdout.write(`${JSON.stringify({ action: 'focus', key: String(body.key ?? '') })}\n`);
        return json(res, 200, { ok: true });
      }
      if (p === '/api/reveal') {
        const target = String(body.path ?? '');
        // 첨부 파일은 Finder에서 그 파일을 골라 보여 준다(바로 열면 실행되는 파일이 있을 수 있어 열지 않는다)
        const att = path.resolve(target);
        if (att.startsWith(ATTACH_DIR + path.sep) && fs.existsSync(att)) {
          execFile('open', ['-R', att]);
          return json(res, 200, { ok: true });
        }
        if (!knownPaths().has(target)) return json(res, 400, { error: '알 수 없는 경로예요' });
        execFile('open', [target]);
        return json(res, 200, { ok: true });
      }
      if (p === '/api/flows') {
        const repo = String(body.repo ?? '');
        const task = String(body.task ?? '').trim();
        if (!task || !knownPaths().has(repo)) return json(res, 400, { error: '저장소와 할 일을 확인해 주세요' });
        execFile(process.execPath, [CLI, 'flow', 'review', task, '--repo', repo, '--detach']);
        return json(res, 200, { ok: true });
      }
      const fm = p.match(/^\/api\/flows\/([\w-]+)\/(hide|diff|discard)$/);
      if (fm) {
        if (fm[2] === 'hide') updateFlow(fm[1], { hidden: true });
        else if (fm[2] === 'discard') discardFlow(fm[1]);
        else runCliInGhostty(['flow', 'diff', fm[1]]);
        tick();
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: '없는 API' });
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });
  server.listen(opts.port, '127.0.0.1');
  server.on('error', (err) => {
    process.stderr.write(`서버를 열지 못했어요: ${err.message}\n`);
    process.exit(1);
  });
}
