// 입력칸에서 고를 모델 목록.
// - Claude: claude --model 이 받는 별칭(최신 모델로 연결). 빈 값이면 설정의 기본 모델.
// - Codex: ~/.codex/models_cache.json(Codex가 받아 둔 모델 목록)에서 목록에 보이는 모델만. 빈 값이면 config.toml의 model.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ModelOption {
  value: string;
  label: string;
  hint?: string;
}

const CLAUDE: ModelOption[] = [
  { value: 'fable', label: 'Fable', hint: '가장 뛰어난 최신 모델(요금제에 따라 못 쓸 수 있어요)' },
  { value: 'opus', label: 'Opus', hint: '깊이 있는 코딩·복잡한 작업' },
  { value: 'sonnet', label: 'Sonnet', hint: '빠르고 균형 잡힌 모델' },
  { value: 'haiku', label: 'Haiku', hint: '가장 빠르고 가벼운 모델' },
];

function codexDefault(): string | undefined {
  try {
    const toml = fs.readFileSync(path.join(os.homedir(), '.codex', 'config.toml'), 'utf8');
    return toml.match(/^model\s*=\s*"([^"]+)"/m)?.[1];
  } catch {
    return undefined;
  }
}

function codexModels(): ModelOption[] {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.codex', 'models_cache.json'), 'utf8'));
    return (d.models ?? [])
      .filter((m: any) => m.visibility === 'list' && typeof m.slug === 'string')
      .map((m: any) => ({ value: m.slug, label: m.display_name ?? m.slug, hint: m.description }));
  } catch {
    return [];
  }
}

export function modelOptions(): { claude: ModelOption[]; codex: ModelOption[] } {
  const cd = codexDefault();
  const codex = codexModels();
  const cdLabel = codex.find((m) => m.value === cd)?.label ?? cd;
  return {
    claude: [{ value: '', label: '기본', hint: 'Claude Code 설정의 기본 모델(지금은 Opus)' }, ...CLAUDE],
    codex: [{ value: '', label: '기본', hint: cdLabel ? `Codex 설정의 기본 모델(${cdLabel})` : 'Codex 설정의 기본 모델' }, ...codex],
  };
}
