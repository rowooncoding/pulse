import { ago, api, confirmDiscardFlow, type Flow } from './api';

const LABEL: Record<string, string> = { running: '진행 중', awaiting_approval: '승인 대기', failed: '실패', stopped: '중단' };

/** 오케스트레이션(자동 교차 리뷰) 흐름 상세 */
export function FlowView({ flow, notify, onRemoved }: { flow?: Flow; notify: (m: string) => void; onRemoved: () => void }) {
  if (!flow) return <div className="empty">흐름을 찾지 못했어요. 숨겼거나 지워졌을 수 있어요.</div>;
  const steps = ['implement', 'review', 'fix', 'finished'];
  const at = steps.indexOf(flow.step);
  const stage = (i: number, name: string, cls: string) => (
    <span className={`stage ${cls} ${flow.status === 'running' && at === i ? 'active' : at > i ? 'done' : ''}`}>{name}</span>
  );
  return (
    <div className="flow">
      <div className="flow-card">
        <div className="flow-top">
          <span className={`flow-status ${flow.status}`}>{LABEL[flow.status]}</span>
          <span className="muted">
            📁 {flow.project} · {flow.branch} · {ago(flow.startedAt)} 시작
          </span>
        </div>
        <h2>“{flow.task}”</h2>
        <div className="stages">
          {stage(0, '구현 · Claude', 'claude')} ›{stage(1, `리뷰${flow.round ? ` ${flow.round}회` : ''} · Codex`, 'codex')} ›
          {stage(2, '반영 · Claude', 'claude')} ›<span className={`stage approve ${flow.status === 'awaiting_approval' ? 'active' : ''}`}>승인</span>
        </div>
        {flow.activity && <div className="activity">↳ {flow.activity}</div>}
        {flow.reviewSummary && (
          <div className={`verdict ${flow.mustFix ? 'bad' : 'good'}`}>
            <b>{flow.mustFix ? `남은 지적 ${flow.mustFix}건` : 'Codex 리뷰 통과'}</b>
            {flow.minor > 0 && <span className="muted"> · 사소한 지적 {flow.minor}건</span>}
            <p>{flow.reviewSummary}</p>
          </div>
        )}
        {flow.error && flow.status !== 'awaiting_approval' && <div className="err">⚠︎ {flow.error}</div>}
        {flow.diffStat && <div className="muted mono">{flow.diffStat}</div>}
        <div className="flow-actions">
          <button className="btn" onClick={() => api.flowDiff(flow.id).catch((e) => notify(e.message))}>
            바뀐 내용 보기 (Ghostty)
          </button>
          <button className="btn ghost" onClick={() => api.reveal(flow.worktree).catch((e) => notify(e.message))}>
            워크트리 폴더 열기
          </button>
          {flow.status !== 'running' && (
            <button className="btn ghost" onClick={() => api.hideFlow(flow.id).catch((e) => notify(e.message))}>
              목록에서 숨기기
            </button>
          )}
          <button
            className="btn ghost danger"
            onClick={async () => {
              if (await confirmDiscardFlow(flow, notify)) onRemoved();
            }}
          >
            {flow.status === 'running' ? '멈추고 지우기' : '지우기'}
          </button>
        </div>
        <p className="muted small">
          커밋·push는 하지 않았어요. 변경을 확인한 뒤 직접 커밋하거나, 필요 없으면 "지우기"로 워크트리·브랜치·기록을 함께 지울 수 있어요.
        </p>
      </div>
    </div>
  );
}
