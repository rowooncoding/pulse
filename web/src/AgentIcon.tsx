import type { AgentName } from './api';

/** 에이전트 표시: Claude Code는 코랄 ✳, Codex는 청록 </> 타일 */
export function AgentIcon({ agent, size = 'md', live = false, done = false }: { agent: AgentName; size?: 'sm' | 'md'; live?: boolean; done?: boolean }) {
  return (
    <span className={`agent-ico ${agent} ${size} ${live ? 'live' : ''} ${done ? 'done' : ''}`} aria-label={agent === 'claude' ? 'Claude Code' : 'Codex'}>
      {agent === 'claude' ? '✳' : '</>'}
    </span>
  );
}

/** 대화에 쓴 에이전트들: 둘 다 썼으면 겹쳐 보이고 마지막 에이전트가 앞에 온다 */
export function AgentStack({ agents, last, live }: { agents: AgentName[]; last?: AgentName; live?: boolean }) {
  const front = last ?? agents[agents.length - 1] ?? 'claude';
  const back = agents.find((a) => a !== front);
  return (
    <span className={`agent-stack ${back ? 'two' : ''}`}>
      {back && <AgentIcon agent={back} size="sm" />}
      <AgentIcon agent={front} live={live} />
    </span>
  );
}

export const AGENT_SHORT: Record<AgentName, string> = { claude: 'Claude Code', codex: 'Codex' };

/** "Claude Code", "Codex", "Claude → Codex" */
export function AgentNames({ agents, last }: { agents: AgentName[]; last?: AgentName }) {
  if (agents.length <= 1) {
    const a = agents[0] ?? last ?? 'claude';
    return <span className={`agent-name ${a}`}>{AGENT_SHORT[a]}</span>;
  }
  const first = agents[0];
  const end = last ?? agents[agents.length - 1];
  const from = first === end ? agents.find((a) => a !== end)! : first;
  return (
    <span className="agent-name both">
      <span className={from}>{from === 'claude' ? 'Claude' : 'Codex'}</span>
      <span className="arrow">⇄</span>
      <span className={end}>{end === 'claude' ? 'Claude' : 'Codex'}</span>
    </span>
  );
}
