// AI 요약: 사용자가 내린 명령과 에이전트의 최종 답변을 Claude로 짧게 요약한다.
// - API 키는 환경 변수 ANTHROPIC_API_KEY 또는 macOS 키체인(서비스 ai-status, 계정 anthropic)에서 읽는다.
// - 같은 글을 두 번 요약하지 않도록 ~/.ai-status/summaries.json 에 저장해 두고 프로세스끼리 공유한다.
// - 키가 없거나 호출이 실패하면 undefined를 돌려주고, 호출하는 쪽은 규칙 기반 요약으로 대신한다.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';

const STATE_DIR = path.join(os.homedir(), '.ai-status');
const CACHE_FILE = path.join(STATE_DIR, 'summaries.json');
const CONFIG_FILE = path.join(STATE_DIR, 'config.json');

/** 한 번에 보내는 글의 최대 길이. 명령·답변 모두 앞부분에 핵심이 있어 요약에는 이 정도면 충분하다 */
const MAX_INPUT_CHARS = 6000;
const CONCURRENCY = 2;
/** 서버 측 거절 대체(fallbacks)를 지원하는 모델. Haiku 5.5처럼 지원하지 않는 모델에는 보내지 않는다 */
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);
/** 실패한 글은 이 시간 동안 다시 시도하지 않는다 */
const RETRY_AFTER_MS = 10 * 60_000;

type Kind = 'prompt' | 'result';

const INSTRUCTIONS: Record<Kind, string> = {
  prompt: [
    '사용자가 코딩 에이전트에게 내린 지시를 대시보드 한 줄로 요약한다.',
    '무엇을 시켰는지 한국어 명사형 구절 하나로, 25자 이내로 쓴다. 예: "결과 요약을 AI 요약으로 변경", "MR 123 리뷰 코멘트 작성".',
    '지시가 짧은 동의·진행 요청("응, 진행해", "ㅇㅇ")처럼 내용이 없으면 앞 맥락 없이 "이전 작업 계속 진행"이라고 쓴다.',
    '요약 구절만 출력한다. 따옴표, 마침표, 설명을 붙이지 않는다.',
  ].join('\n'),
  result: [
    '코딩 에이전트가 작업을 마치고 남긴 최종 답변을, 사용자가 대시보드에서 한눈에 결과를 알 수 있게 한 문장으로 요약한다.',
    '한국어 한 문장, 45자 이내, "~했습니다/~입니다" 체로 쓴다. 무엇을 했고 결과가 어떤지가 드러나야 한다.',
    '예: "병합을 확인했고 브랜치와 워크트리도 모두 지웠습니다", "상태 라벨을 Draft에서 Open으로 바꿨습니다".',
    '답변이 질문이나 확인 요청으로 끝나면 그 요청을 요약한다. 예: "MR 올리기 전 승인을 기다리고 있습니다".',
    '요약 문장만 출력한다. 따옴표나 설명을 붙이지 않는다.',
  ].join('\n'),
};

interface Config {
  model?: string;
  enabled?: boolean;
}

function readConfig(): Config {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function readKey(): string | undefined {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;
  try {
    const k = execFileSync('/usr/bin/security', ['find-generic-password', '-s', 'ai-status', '-a', 'anthropic', '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    return k || undefined;
  } catch {
    return undefined;
  }
}

const hash = (s: string) => crypto.createHash('sha1').update(s).digest('hex');

export class Summarizer {
  private cache: Record<string, string> = {};
  private cacheMtime = -1;
  private pending = new Set<string>();
  private failedAt = new Map<string, number>();
  private queue: { id: string; kind: Kind; text: string }[] = [];
  private running = 0;
  private client: Anthropic | null | undefined;
  private disabled = false;
  private keyCheckedAt = 0;
  private model = 'claude-opus-5-5';
  /** 마지막 오류(상태 표시용) */
  lastError?: string;

  /** live=false면 저장된 요약만 읽고 API는 부르지 않는다(터미널 대시보드 등) */
  constructor(private readonly live: boolean) {
    const cfg = readConfig();
    if (cfg.model) this.model = cfg.model;
    if (cfg.enabled === false) this.disabled = true;
  }

  /** 설정에서 끈 상태({"enabled": false}) */
  get isDisabled(): boolean {
    return this.disabled;
  }

  get available(): boolean {
    return this.getClient() !== null;
  }

  private getClient(): Anthropic | null {
    if (this.disabled) return null;
    if (this.client) return this.client;
    // 키가 없으면 1분마다 다시 확인한다(ai-status ai-key로 등록하면 재시작 없이 켜진다)
    if (this.client === null && Date.now() - this.keyCheckedAt < 60_000) return null;
    this.keyCheckedAt = Date.now();
    const apiKey = readKey();
    this.client = apiKey ? new Anthropic({ apiKey, maxRetries: 2, timeout: 60_000 }) : null;
    return this.client;
  }

  private syncCache() {
    let m: number;
    try {
      m = fs.statSync(CACHE_FILE).mtimeMs;
    } catch {
      m = 0;
    }
    if (m === this.cacheMtime) return;
    this.cacheMtime = m;
    try {
      this.cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    } catch {
      this.cache = {};
    }
  }

  private save(id: string, value: string) {
    this.syncCache(); // 다른 프로세스가 쓴 것과 합친다
    this.cache[id] = value;
    // 너무 커지지 않게 오래된 것부터 정리
    const keys = Object.keys(this.cache);
    if (keys.length > 2000) for (const k of keys.slice(0, keys.length - 2000)) delete this.cache[k];
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.writeFileSync(CACHE_FILE, JSON.stringify(this.cache));
      this.cacheMtime = fs.statSync(CACHE_FILE).mtimeMs;
    } catch {
      // 저장 실패해도 메모리 캐시로 계속
    }
  }

  /**
   * 요약을 돌려준다. 아직 없으면(첫 요청) 백그라운드로 요약을 시작하고 undefined를 돌려준다.
   * 다음 collect 때 요약이 채워진다.
   */
  get(kind: Kind, text: string | undefined, context?: string): string | undefined {
    if (!text?.trim()) return undefined;
    const body = context ? `${context}\n\n---\n${text}` : text;
    const id = `${kind}:${this.model}:${hash(body)}`;
    this.syncCache();
    if (this.cache[id]) return this.cache[id];
    if (!this.live || this.pending.has(id)) return undefined;
    const failed = this.failedAt.get(id);
    if (failed && Date.now() - failed < RETRY_AFTER_MS) return undefined;
    if (!this.getClient()) return undefined;
    this.pending.add(id);
    this.queue.push({ id, kind, text: body });
    this.pump();
    return undefined;
  }

  private pump() {
    while (this.running < CONCURRENCY && this.queue.length) {
      const job = this.queue.shift()!;
      this.running++;
      this.run(job)
        .catch(() => {})
        .finally(() => {
          this.running--;
          this.pending.delete(job.id);
          this.pump();
        });
    }
  }

  private async run(job: { id: string; kind: Kind; text: string }) {
    const client = this.getClient();
    if (!client) return;
    const input = job.text.length > MAX_INPUT_CHARS ? `${job.text.slice(0, MAX_INPUT_CHARS)}\n…(이하 생략)` : job.text;
    try {
      const response = await client.beta.messages.create({
        model: this.model,
        max_tokens: 2000,
        // 짧은 요약이라 깊게 생각할 필요가 없다
        output_config: { effort: 'low' },
        // 안전 분류기가 거절하면 서버가 다른 모델로 다시 시도한다(지원 모델만)
        ...(FALLBACK_MODELS.has(this.model)
          ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
          : {}),
        system: INSTRUCTIONS[job.kind],
        messages: [{ role: 'user', content: input }],
      });
      if (response.stop_reason === 'refusal') {
        this.failedAt.set(job.id, Date.now());
        this.lastError = 'refusal';
        return;
      }
      const text = response.content
        .flatMap((b) => (b.type === 'text' ? [b.text] : []))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^["“'‘]|["”'’]$/g, '');
      if (text) {
        this.save(job.id, text);
        this.lastError = undefined;
      }
    } catch (error) {
      this.failedAt.set(job.id, Date.now());
      if (error instanceof Anthropic.AuthenticationError) {
        // 키가 잘못됐으면 더 부르지 않는다(키를 다시 넣고 앱을 재시작하면 다시 시도)
        this.client = null;
        this.lastError = 'invalid_api_key';
      } else if (error instanceof Anthropic.RateLimitError) {
        this.lastError = 'rate_limited';
      } else if (error instanceof Anthropic.APIError) {
        this.lastError = `api_error_${error.status}`;
      } else {
        this.lastError = 'network_error';
      }
    }
  }
}
