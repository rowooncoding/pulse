import { useEffect, useState } from 'react';
import { SCRATCH, api, inApp, native, type AgentName, type ModelOptions, type Permission, type Repo } from './api';
import { Composer } from './Composer';
import { Dropdown, Icons, Switch } from './Dropdown';

/** 목록 맨 아래 '다른 폴더 고르기…'(실제 값이 아니라 고르기 창을 띄우는 항목) */
const PICK = '__pick__';

/** 새 채팅: 저장소를 고르고 첫 말을 보내면 대화가 만들어진다. '자동 교차 리뷰'를 켜면 흐름으로 시작 */
export function NewChat(p: { models?: ModelOptions; repos: Repo[]; onCreated: (id: string) => void; onFlowStarted: () => void; notify: (m: string) => void }) {
  const [repo, setRepo] = useState('');
  // 방금 고른 폴더(서버 목록에 올라오기 전까지 여기서 보여 준다)
  const [picked, setPicked] = useState<Repo | null>(null);
  const repos = picked && !p.repos.some((r) => r.path === picked.path) ? [picked, ...p.repos] : p.repos;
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
    if (saved === SCRATCH || (saved && repos.some((r) => r.path === saved))) setRepo(saved);
    else if (repos[0]) setRepo(repos[0].path);
  }, [repos, repo]);
  useEffect(() => {
    if (repo) localStorage.setItem('repo', repo);
  }, [repo]);
  const noFolder = repo === SCRATCH;
  // git 저장소가 아닌 폴더는 워크트리·자동 교차 리뷰를 쓸 수 없다
  const git = !noFolder && repos.find((r) => r.path === repo)?.git !== false;

  // git이 아닌 곳으로 바꾸면 자동 교차 리뷰를 끈다(워크트리가 필요해서)
  useEffect(() => {
    if (!git && auto) setAuto(false);
  }, [git, auto]);

  // 아무 폴더나 작업 공간으로: 앱에서는 macOS 고르기 창, 브라우저에서는 경로를 직접 적는다
  const pickWorkspace = async () => {
    try {
      let path = '';
      if (inApp) {
        [path = ''] = await native.pick({ folders: true, files: false, multiple: false, prompt: '여기서 작업', message: '이 폴더를 작업 공간으로 써요. 에이전트가 이 폴더 안에서 파일을 읽고 고쳐요.' });
      } else {
        path = (window.prompt('작업 공간으로 쓸 폴더의 전체 경로를 적어 주세요(예: /Users/<이름>/Documents/보고서)') ?? '').trim();
      }
      if (!path) return;
      const f = await api.addWorkspace(path);
      setPicked(f);
      setRepo(f.path);
    } catch (e) {
      p.notify((e as Error).message);
    }
  };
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
          onSend={async (text, _mode, images, files, folders) => {
            if (!repo) {
              p.notify('작업할 곳을 골라 주세요');
              throw new Error('작업할 곳 없음');
            }
            try {
              const flow = auto && git;
              if (flow && (images.length || files.length || folders.length)) throw new Error('자동 교차 리뷰에는 아직 사진·파일·폴더를 넣을 수 없어요. 빼거나 교차 리뷰를 꺼 주세요.');
              if (flow) {
                await api.startFlow(repo, text);
                p.onFlowStarted();
              } else {
                const r = await api.create({ cwd: repo, agent, permission: perm, text, images, files, folders, worktree: worktree && git, model: models[agent] ?? '', chrome: agent === 'claude' && chrome, viaApp: agent === 'codex' && viaApp });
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
            onChange={(v) => (v === PICK ? void pickWorkspace() : setRepo(v))}
            width={340}
            placement="down"
            searchable={repos.length > 6}
            title={repo}
            options={[
              { value: SCRATCH, label: '폴더 없이', hint: '빈 작업 공간을 새로 만들어요 · 질문·조사·간단한 작업용', icon: <span className="scratch-ico">✦</span>, tone: 'scratch' },
              ...repos.map((r) => ({ value: r.path, label: r.name, hint: `${r.git === false ? '폴더 · ' : ''}${r.path.replace(/^\/Users\/[^/]+/, '~')}`, icon: Icons.folder, tone: 'repo' })),
              { value: PICK, label: '다른 폴더 고르기…', hint: inApp ? '아무 폴더나 작업 공간으로 써요(git 저장소가 아니어도 돼요)' : '폴더 경로를 적어서 작업 공간으로 써요', icon: Icons.folder, tone: 'pick' },
            ]}
          />
          {!auto && git && (
            <Switch
              checked={worktree}
              onChange={setWorktree}
              label="워크트리에서 작업"
              title="켜면 이 대화만을 위한 워크트리(~/.ai-status/worktrees)와 브랜치(첫 메시지를 보고 feature/… 또는 fix/…로 이름을 지어요)를 만들어 그 안에서 작업해요. 원래 폴더는 건드리지 않아요."
            />
          )}
          {git && (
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
              {!git && <span className="muted-note"> 에서 바로 작업해요 · git 저장소가 아니라 워크트리·자동 교차 리뷰는 쓸 수 없어요</span>}
              {git && !auto && worktree && <span className="wt-note"> → 새 워크트리 · 브랜치 feature/… 또는 fix/…</span>}
              {git && !auto && !worktree && <span className="muted-note"> 에서 바로 작업해요</span>}
              {git && auto && <span className="wt-note"> → 자동 교차 리뷰는 항상 새 워크트리에서 돌아요</span>}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
