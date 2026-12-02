// 화면 테마: <html data-theme="…">로 색 토큰과 배경 장면을 바꾼다. 고른 테마는 이 기기에 기억한다.
import xmasScene from './xmas-scene.svg';

export type ThemeId = 'default' | 'xmas';

export interface ThemeInfo {
  id: ThemeId;
  name: string;
  desc: string;
  /** 고르기 창의 미리보기 배경(CSS background 값) */
  preview: string;
}

export const THEMES: ThemeInfo[] = [
  {
    id: 'default',
    name: '기본 · 오로라',
    desc: '어두운 바탕에 Claude 코랄·보라·Codex 청록 빛이 천천히 흐르는 기본 테마',
    preview: 'radial-gradient(circle at 20% 20%, rgba(255,122,77,.7), transparent 55%), radial-gradient(circle at 85% 30%, rgba(45,212,191,.6), transparent 55%), radial-gradient(circle at 50% 100%, rgba(139,92,246,.6), transparent 60%), #16171c',
  },
  {
    id: 'xmas',
    name: '크리스마스',
    desc: '트리와 눈사람, 가로등이 있는 눈 내리는 밤. 따뜻한 금빛 강조색과 아래에 쌓이는 눈',
    preview: `url("${xmasScene}") center / cover, #252427`,
  },
];

export const XMAS_SCENE_URL = xmasScene;

const KEY = 'pulse-theme';

export function loadTheme(): ThemeId {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'xmas' ? 'xmas' : 'default';
  } catch {
    return 'default';
  }
}

export function applyTheme(id: ThemeId) {
  document.documentElement.dataset.theme = id;
  try {
    localStorage.setItem(KEY, id);
  } catch {
    // 저장 못 해도 이번 실행에는 적용된다
  }
}
