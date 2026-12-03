import { useEffect, useState } from 'react';
import { SCRATCH, api, type AgentName, type ModelOptions, type Permission, type Repo } from './api';
import { Composer } from './Composer';
import { Dropdown, Icons, Switch } from './Dropdown';

/** 새 채팅: 저장소를 고르고 첫 말을 보내면 대화가 만들어진다. '자동 교차 리뷰'를 켜면 흐름으로 시작 */
export function NewChat(p: { models?: ModelOptions; repos: Repo[]; onCreated: (id: string) => void; onFlowStarted: () => void; notify: (m: string) => void }) {
  const [repo, setRepo] = useState('');
  const [agent, setAgent] = useState<AgentName>(() => (localStorage.getItem('agent') as AgentName) || 'claude');
  const [perm, setPerm] = useState<Permission>(() => (localStorage.getItem('perm') as Permission) || 'edit');
  const [auto, setAuto] = useState(false);
  // 에이전트별로 마지막에 고른 모델을 기억한다
  const [models, setModels] = useState<Partial<Record<AgentName, string>>>(() => {
    try {
      return JSON.parse(localStorage.getItem('models') ?? '{}');
    } catch {
      return {};
    }
  });
  useEffect(() => localStorage.setItem('models', JSON.stringify(models)), [models]);
  const [worktree, setWorktree] = useState(() => localStorage.getItem('worktree') === '1');
  // Chrome 제어는 위험할 수 있어 새 채팅마다 꺼진 상태로 시작한다
  const [chrome, setChrome] = useState(false);
  const [viaApp, setViaApp] = useState(false);
  useEffect(() => localStorage.setItem('worktree', worktree ? '1' : '0'), [worktree]);

  // 마지막에 고른 곳(폴더 없이 포함)을 기억한다
  useEffect(() => {
    if (repo) return;
    const saved = localStorage.getItem('repo');
    if (saved === SCRATCH || (saved && p.repos.some((r) => r.path === saved))) setRepo(saved);
    else if (p.repos[0]) setRepo(p.repos[0].path);
  }, [p.repos, repo]);
  useEffect(() => {
    if (repo) localStorage.setItem('repo', repo);
  }, [repo]);
  const noFolder = repo === SCRATCH;
  useEffect(() => localStorage.setItem('agent', agent), [agent]);
  useEffect(() => localStorage.setItem('perm', perm), [perm]);

  return (
    <div className="newchat">
      <div className="hero">
        <h1 className="hero-title">
          무엇을 <span className="grad">시킬까요?</span>
        </h1>
        <p>
          에이전트를 골라 대화하고, 필요하면 <b>넘기기</b>로 다른 에이전트에게 리뷰나 이어서 작업을 맡길 수 있어요.
        </p>
      </div>
      <div className="newchat-box">
        <Composer
          autoFocus
          cwd={repo}
          model={models[agent] ?? ''}
          onModel={(m) => setModels((x) => ({ ...x, [agent]: m }))}
          modelOptions={auto ? undefined : p.models}
          chrome={chrome}
          onChrome={auto ? undefined : setChrome}
          viaApp={viaApp}
          onViaApp={auto ? undefined : setViaApp}
          agent={agent}
          onAgent={setAgent}
          permission={perm}
          onPermission={setPerm}
          placeholder={auto ? '할 일을 적으면 Claude가 구현하고 Codex가 리뷰해요 (Enter 시작)' : undefined}
          onSend={async (text, _mode, images, files) => {
            if (!repo) {
              p.notify('저장소를 골라 주세요');
              throw new Error('저장소 없음');
            }
            try {
              if (auto && !noFolder && (images.length || files.length)) throw new Error('자동 교차 리뷰에는 아직 사진·파일을 넣을 수 없어요. 빼거나 교차 리뷰를 꺼 주세요.');
              if (auto && !noFolder) {
                await api.startFlow(repo, text);
                p.onFlowStarted();
              } else {
                const r = await api.create({ cwd: repo, agent, permission: perm, text, images, files, worktree: worktree && !noFolder, model: models[agent] ?? '', chrome: agent === 'claude' && chrome, viaApp: agent === 'codex' && viaApp });
                p.onCreated(r.id);
              }
            } catch (e) {
              p.notify((e as Error).message);
              throw e;
            }
          }}
        />
        {/* 작업 설정: 어디서(저장소), 어떻게(워크트리·자동 교차 리뷰) */}
        <div className="newchat-opts">
          <Dropdown
            label="어디서 작업할까요"
            value={repo}
            onChange={setRepo}
            width={340}
            placement="down"
            searchable={p.repos.length > 6}
            title={repo}
            options={[
              { value: SCRATCH, label: '폴더 없이', hint: '빈 작업 공간을 새로 만들어요 · 질문·조사·간단한 작업용', icon: <span className="scratch-ico">✦</span>, tone: 'scratch' },
              ...p.repos.map((r) => ({ value: r.path, label: r.name, hint: r.path.replace(/^\/Users\/[^/]+/, '~'), icon: Icons.folder, tone: 'repo' })),
            ]}
          />
          {!auto && !noFolder && (
            <Switch
              checked={worktree}
              onChange={setWorktree}
              label="워크트리에서 작업"
              title="켜면 이 대화만을 위한 워크트리(~/.ai-status/worktrees)와 브랜치(첫 메시지를 보고 feature/… 또는 fix/…로 이름을 지어요)를 만들어 그 안에서 작업해요. 원래 폴더는 건드리지 않아요."
            />
          )}
          {!noFolder && (
          <Switch
            checked={auto}
            onChange={setAuto}
            label="자동 교차 리뷰"
            title="Claude 구현 → Codex 리뷰 → 반영(최대 2번)을 자동으로 돌리고 승인 대기로 멈춰요"
          />
          )}
        </div>
        <div className="repo-path">
          {noFolder ? (
            <span className="scratch-note">✦ 대화마다 빈 작업 공간(~/.ai-status/scratch/…)을 새로 만들어 그 안에서 작업해요. 저장소 규칙 없이 내 기본 설정·스킬만 적용돼요.</span>
          ) : (
            <>
              {repo.replace(/^\/Users\/[^/]+/, '~')}
              {!auto && worktree && <span className="wt-note"> → 새 워크트리 · 브랜치 feature/… 또는 fix/…</span>}
              {!auto && !worktree && <span className="muted-note"> 에서 바로 작업해요</span>}
              {auto && <span className="wt-note"> → 자동 교차 리뷰는 항상 새 워크트리에서 돌아요</span>}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
