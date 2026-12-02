import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { api, type Usage, type UsageWindow } from './api';
import { AgentIcon } from './AgentIcon';

/** 퍼센트 → 상태 색(여유 초록 · 주의 노랑 · 거의 다 씀 빨강) */
const tone = (p: number) => (p >= 85 ? 'hot' : p >= 60 ? 'warm' : 'ok');

function untilText(at?: number): string | undefined {
  if (!at) return undefined;
  const ms = at - Date.now();
  if (ms <= 0) return '곧 초기화';
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}분 뒤 초기화`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}시간 ${m % 60}분 뒤 초기화`;
  return `${Math.round(h / 24)}일 뒤 초기화`;
}

const whenText = (at?: number) =>
  at ? new Date(at).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit' }) : '';

/** 둥근 게이지 */
function Ring({ w, agent }: { w: UsageWindow; agent: 'claude' | 'codex' }) {
  const r = 46;
  const len = 2 * Math.PI * r;
  const p = Math.max(0, Math.min(100, w.percent));
  return (
    <div className={`ring-card ${tone(p)}`}>
      <svg viewBox="0 0 120 120" width="120" height="120" className="ring" role="img" aria-label={`${w.label} ${p}% 사용`}>
        <defs>
          <linearGradient id={`rg-${agent}-${w.label}`} x1="0" y1="0" x2="1" y2="1">
            {agent === 'claude' ? (
              <>
                <stop offset="0" stopColor="#FF9A6E" />
                <stop offset="1" stopColor="#F472B6" />
              </>
            ) : (
              <>
                <stop offset="0" stopColor="#5EEAD4" />
                <stop offset="1" stopColor="#60A5FA" />
              </>
            )}
          </linearGradient>
        </defs>
        <circle cx="60" cy="60" r={r} className="ring-track" />
        <circle
          cx="60"
          cy="60"
          r={r}
          className="ring-bar"
          stroke={`url(#rg-${agent}-${w.label})`}
          strokeDasharray={`${(len * p) / 100} ${len}`}
          transform="rotate(-90 60 60)"
          style={{ '--len': len } as CSSProperties}
        />
        <text x="60" y="58" textAnchor="middle" className="ring-num">
          {Math.round(p)}
          <tspan className="ring-pct">%</tspan>
        </text>
        <text x="60" y="78" textAnchor="middle" className="ring-sub">
          사용
        </text>
      </svg>
      <div className="ring-label">{w.label}</div>
      <div className="ring-reset" title={w.resetsAt ? whenText(w.resetsAt) : w.resetsText}>
        {untilText(w.resetsAt) ?? (w.resetsText ? `초기화 ${w.resetsText}` : '')}
      </div>
      {w.resetsAt && <div className="ring-when">{whenText(w.resetsAt)}</div>}
    </div>
  );
}

/** Claude가 영어로 주는 "많이 쓴 이유" 문구를 우리말로(모르는 문구는 그대로) */
function koTip(t: string): string {
  const rules: [RegExp, string][] = [
    [/^Start fresh when you switch tasks/i, '작업을 바꿀 때 새로 시작하기 · /clear로 대화 비우기'],
    [/^Check which models your subagents use/i, '하위 에이전트가 쓰는 모델 확인하기 · 하위 에이전트를 쓴 세션 전체 기준'],
    [/^Review sessions active over many hours/i, '여러 시간 켜 둔 세션 살펴보기 · 8시간 이상에 걸쳐 요청이 있었던 세션'],
    [/^Long conversations/i, '긴 대화 · 대화가 길수록 매 요청이 무거워져요'],
    [/^Large files/i, '큰 파일 읽기'],
  ];
  for (const [re, ko] of rules) if (re.test(t)) return ko;
  // "Trim <경로> · 3k tokens per request" → 요청마다 함께 들어가는 규칙 파일 줄이기
  const trim = t.match(/^Trim\s+(.+?)\s*·\s*([\d.,]+k?)\s*tokens per request/i);
  if (trim) return `요청마다 함께 들어가는 파일 줄이기 · ${trim[1].split('/').slice(-3).join('/')} (요청당 ${trim[2]} 토큰)`;
  // "Turn off <이름> when you don't need it"
  const off = t.match(/^Turn off\s+(.+?)\s+when you don'?t need it/i);
  if (off) return `필요 없을 때 ${off[1]} 끄기`;
  return t;
}

function koSummary(s?: string): string | undefined {
  if (!s) return undefined;
  const m = s.match(/^Last\s+(\d+)\s*([dh])\s*·\s*([\d,]+)\s*requests?\s*·\s*([\d,]+)\s*sessions?/i);
  if (!m) return s;
  const span = m[2].toLowerCase() === 'd' ? `최근 ${m[1]}일` : `최근 ${m[1]}시간`;
  return `${span} · 요청 ${Number(m[3].replace(/,/g, '')).toLocaleString('ko-KR')}건 · 세션 ${m[4]}개 (이 Mac 기준)`;
}

const ago = (at?: number) => {
  if (!at) return '';
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 60) return '방금';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}분 전`;
  return `${Math.round(m / 60)}시간 전`;
};

export function UsageView({ notify }: { notify: (m: string) => void }) {
  const [u, setU] = useState<Usage>();
  const [sec, setSec] = useState(0);
  const [loading, setLoading] = useState(false);

  const load = useCallback(
    async (refresh = false) => {
      setLoading(true);
      try {
        setU(await api.usage(refresh));
      } catch (e) {
        notify((e as Error).message);
      } finally {
        setLoading(false);
      }
    },
    [notify],
  );

  // 열려 있는 동안 2분마다 새로
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 120_000);
    return () => clearInterval(t);
  }, [load]);

  const maxDay = Math.max(1, ...(u?.pulse.days.map((d) => d.claude + d.codex) ?? [1]));

  return (
    <div className="usage">
      <div className="usage-head">
        <div>
          <h1>사용량</h1>
          <p>Claude Code와 Codex는 내 계정(구독)으로 돌아가요. 두 계정의 사용 한도를 한곳에서 봐요.</p>
        </div>
        <button className={`btn refresh ${loading ? 'busy' : ''}`} onClick={() => void load(true)} disabled={loading}>
          <span className="refresh-ico">⟳</span> {loading ? '확인하는 중…' : '지금 다시 확인'}
        </button>
      </div>

      {!u && <div className="empty">불러오는 중…</div>}
      {u && (
        <div className="usage-grid">
          {/* Claude */}
          <section className="usage-card claude">
            <header>
              <AgentIcon agent="claude" />
              <b>Claude Code</b>
              {u.claude.plan && <span className="plan">{u.claude.plan}</span>}
              <span className="grow" />
              <span className="checked">{u.claude.ok ? `${ago(u.claude.checkedAt)} 확인` : ''}</span>
            </header>
            {u.claude.ok ? (
              <div className="rings">
                {u.claude.windows.map((w) => (
                  <Ring key={w.label} w={w} agent="claude" />
                ))}
              </div>
            ) : (
              <div className="err">⚠︎ {u.claude.error ?? '사용량을 읽지 못했어요'}</div>
            )}
            {(u.claude.sections?.length ?? 0) > 0 && (
              <div className="contrib">
                <div className="contrib-top">
                  <div className="contrib-head">어디에 많이 썼나요</div>
                  {(u.claude.sections?.length ?? 0) > 1 && (
                    <span className="codebox-seg" role="tablist" aria-label="기간">
                      {u.claude.sections!.map((s, i) => (
                        <button key={i} role="tab" aria-selected={sec === i} className={sec === i ? 'on' : ''} onClick={() => setSec(i)}>
                          {(koSummary(s.summary) ?? '').split(' · ')[0] || `구간 ${i + 1}`}
                        </button>
                      ))}
                    </span>
                  )}
                </div>
                {u.claude.sections![Math.min(sec, u.claude.sections!.length - 1)].summary && (
                  <div className="contrib-sum">{koSummary(u.claude.sections![Math.min(sec, u.claude.sections!.length - 1)].summary)}</div>
                )}
                {u.claude.sections![Math.min(sec, u.claude.sections!.length - 1)].items.map((c, i) => (
                  <div key={i} className="contrib-row" title={c.text}>
                    <span className="contrib-bar">
                      <i style={{ width: `${c.percent}%` }} />
                    </span>
                    <span className="contrib-pct">{c.percent}%</span>
                    <span className="contrib-text">{koTip(c.text)}</span>
                  </div>
                ))}
                <div className="contrib-note">대략적인 값이에요. 이 Mac의 세션만 세고, 항목끼리 겹칠 수 있어요.</div>
              </div>
            )}
          </section>

          {/* Codex */}
          <section className="usage-card codex">
            <header>
              <AgentIcon agent="codex" />
              <b>Codex</b>
              {u.codex.plan && <span className="plan">{u.codex.plan.toUpperCase()}</span>}
              <span className="grow" />
              <span className="checked" title="Codex가 마지막으로 기록한 시각이에요. Codex를 쓰면 새로 기록돼요.">
                {u.codex.recordedAt ? `${ago(u.codex.recordedAt)} 기록` : ''}
              </span>
            </header>
            {u.codex.ok ? (
              <div className="rings">
                {u.codex.windows.map((w) => (
                  <Ring key={w.label} w={w} agent="codex" />
                ))}
              </div>
            ) : (
              <div className="err">⚠︎ {u.codex.error}</div>
            )}
            {u.codex.credits !== undefined && (
              <div className="credits">
                <span>남은 크레딧</span>
                <b>{u.codex.credits === Infinity ? '무제한' : u.codex.credits.toLocaleString('ko-KR')}</b>
              </div>
            )}
            <div className="contrib-note">Codex는 따로 물어볼 명령이 없어서, Codex가 작업할 때 남기는 최근 기록을 보여 줘요.</div>
          </section>

          {/* Pulse에서 쓴 양 */}
          <section className="usage-card pulse">
            <header>
              <b>Pulse에서 보낸 답변</b>
              <span className="grow" />
              <span className="checked">최근 7일</span>
            </header>
            <div className="spend">
              <div className="spend-cell">
                <span className="lbl">오늘</span>
                <b>
                  <i className="c">✳ {u.pulse.today.claude.turns}</i> <i className="x">{'</>'} {u.pulse.today.codex.turns}</i>
                </b>
                {u.pulse.today.claude.cost > 0 && <span className="cost">Claude 환산 ${u.pulse.today.claude.cost.toFixed(2)}</span>}
              </div>
              <div className="spend-cell">
                <span className="lbl">7일</span>
                <b>
                  <i className="c">✳ {u.pulse.week.claude.turns}</i> <i className="x">{'</>'} {u.pulse.week.codex.turns}</i>
                </b>
                {u.pulse.week.claude.cost > 0 && <span className="cost">Claude 환산 ${u.pulse.week.claude.cost.toFixed(2)}</span>}
              </div>
            </div>
            <div className="days" role="img" aria-label="최근 7일 날짜별 답변 수">
              {u.pulse.days.map((d) => (
                <div key={d.at} className="day" title={`${new Date(d.at).toLocaleDateString('ko-KR', { month: 'numeric', day: 'numeric' })} · Claude ${d.claude} · Codex ${d.codex}`}>
                  <div className="day-bars">
                    <span className="b x" style={{ height: `${(d.codex / maxDay) * 100}%` }} />
                    <span className="b c" style={{ height: `${(d.claude / maxDay) * 100}%` }} />
                  </div>
                  <span className="day-lbl">{new Date(d.at).toLocaleDateString('ko-KR', { weekday: 'narrow' })}</span>
                </div>
              ))}
            </div>
            <div className="contrib-note">"환산"은 API 요금으로 계산한 값이라 구독 요금과는 달라요. 구독 사용량은 위 한도를 보세요.</div>
          </section>
        </div>
      )}
    </div>
  );
}
