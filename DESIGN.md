# ai-status 설계안

Claude Code와 Codex에서 지금 어떤 작업이 돌고 있는지 한 화면에서 보는 개인용 대시보드.
명령은 각 앱에서 내리고, 이 앱은 **읽기 전용으로 상태만 보여준다.**

## 1. 핵심 원칙

- **수동 관찰(passive)**: 두 도구가 이미 디스크에 남기는 파일만 읽는다. 각 도구의 설정을 바꾸거나 프로세스에 붙지 않는다.
- **어댑터 분리**: 두 도구의 내부 파일 형식은 공개 API가 아니라 버전업 때 바뀔 수 있다. 도구별 읽기 코드를 어댑터로 격리하고, 화면은 공통 모델만 본다.
- **데몬 없음(1단계)**: 대시보드를 켜 둔 동안만 파일을 감시한다. 상태 저장소도 따로 두지 않는다.

## 2. 데이터 소스 (이 Mac에서 확인한 것)

### Claude Code

| 파일 | 얻는 정보 |
|---|---|
| `~/.claude/sessions/<pid>.json` | 세션 하나당 파일 하나. `pid`, `sessionId`, `cwd`, `name`(세션 제목), `status`(`busy`/`idle`), `statusUpdatedAt`, `entrypoint`(`claude-desktop`/CLI), `startedAt` |
| `~/.claude/projects/<cwd 슬러그>/<sessionId>.jsonl` | 대화 기록. 끝부분만 읽어 "마지막으로 한 일"(최근 도구 호출, 마지막 응답 한 줄)을 뽑는다 |

- 세션 파일 하나로 "어디서(cwd) 무엇이(name) 돌고 있는지(status)"가 거의 다 나온다. 가장 믿을 만한 소스.
- 살아 있는지는 `pid`로 확인한다(`process.kill(pid, 0)`). 프로세스가 죽었는데 파일이 남아 있으면 "종료"로 표시한다.

### Codex

| 파일 | 얻는 정보 |
|---|---|
| `~/.codex/session_index.jsonl` | 스레드 `id` → `thread_name`(제목), `updated_at` |
| `~/.codex/sessions/YYYY/MM/DD/rollout-<시각>-<id>.jsonl` | 첫 줄 `session_meta`: `cwd`, `originator`/`source`(데스크톱 앱인지 CLI인지). 이후 `event_msg` 이벤트 |

상태 판정에 쓰는 `event_msg` 종류(최근 2주 기록에서 확인):

- `task_started` → 실행 중
- `task_complete` → 이번 턴 완료
- `turn_aborted` → 중단됨
- `token_count` → 토큰 사용량(선택 표시)
- `item_completed` → 활동 중이라는 신호(마지막 활동 시각 갱신용)

- Codex는 데스크톱 앱 데몬 하나가 여러 스레드를 돌려서 **스레드별 pid가 없다.** 그래서 "마지막 이벤트가 `task_started` 이후 미완료 + 최근 N분 안에 파일이 갱신됨"이면 실행 중으로 본다. N분 넘게 조용하면 "응답 없음?"으로 흐리게 표시한다.
- `archived_sessions/`는 보관된 스레드라 제외한다.
- 승인 대기 이벤트는 최근 기록에 없었다(전체 권한으로 쓰는 중이라 추정). 필요하면 3단계에서 따로 잡는다.

## 3. 공통 모델

```ts
type Tool = 'claude' | 'codex';
type State =
  | 'running'    // 지금 작업 중
  | 'waiting'    // 사용자 입력·승인 대기 (3단계부터)
  | 'done'       // 마지막 턴이 끝났고 아직 안 봄
  | 'idle'       // 끝났고 이미 봄 / 오래됨
  | 'aborted'    // 중단됨
  | 'stale'      // 실행 중이라는데 오래 조용함
  | 'exited';    // 프로세스 종료

interface AgentSession {
  tool: Tool;
  id: string;
  title: string;          // Claude name / Codex thread_name
  cwd: string;
  project: string;        // cwd에서 뽑은 저장소 이름
  branch?: string;        // cwd에서 `git branch --show-current` (캐시)
  worktree?: string;      // .claude/worktrees/<이름> 형태면 추출
  surface: 'desktop' | 'cli';
  state: State;
  stateSince: number;     // 이 상태가 된 시각 → "12분째 실행 중"
  lastActivityAt: number;
  lastAction?: string;    // "Bash: pnpm test", "Edit: src/foo.ts" 같은 한 줄
  tokens?: number;
}
```

`done`과 `idle` 구분: 대시보드가 "완료" 전환을 본 뒤 사용자가 그 행을 확인(선택·Enter)하기 전까지 `done`으로 강조한다. 확인 여부만 `~/.ai-status/seen.json`에 저장한다.

## 4. 구조

```
src/
  adapters/
    claude.ts     // sessions/*.json + 트랜스크립트 tail → AgentSession[]
    codex.ts      // session_index + rollout tail → AgentSession[]
  core/
  util/
    jsonl.ts      // 큰 jsonl을 끝부분부터 읽고 이후엔 새로 붙은 바이트만 읽기
    git.ts        // cwd → branch (1분 캐시, 비동기)
    describe.ts   // 도구 호출을 "도구  인자" 한 줄로
  store.ts        // 세션 병합·정렬, done/seen 처리, 동시 작업 감지
  ui/App.tsx      // Ink 화면
  open.ts         // Ghostty AppleScript로 대시보드 창 열기
  cli.tsx         // `ai-status`, `--json`, `open`
```

- 스택: Node + TypeScript + Ink(React 문법 TUI). 파일 감시 라이브러리 없이 1.5초마다 크기·수정 시각을 보고 바뀐 부분만 읽는다(Codex 폴더 목록은 10초마다 다시 훑음).
- 트랜스크립트는 수 MB까지 커지므로 끝부분만 읽고, 파일별 읽은 위치(offset)를 기억해 증분으로만 읽는다.
- `--json` 출력은 2단계 메뉴바와 다른 확장의 공용 입구가 된다.

## 5. 화면 (TUI)

기본 원칙: **도구가 1차 분류, 상태가 2차 분류.** 화면을 Claude Code / Codex 두 패널로 나누고, 각 패널 안에서 상태별 섹션으로 묶는다.

```
 ai-status                                ● 실행 3   ✓ 완료 1   ○ 대기 5    09:41
╭─ ▌Claude Code ───────── ●2 ✓1 ○3 ─╮ ╭─ ▌Codex ─────────────── ●1 ✓0 ○2 ─╮
│ 실행 중                             │ │ 실행 중                             │
│ ⠹ 회원가입 폼 입력 검증 값 수정  12m │ │ ⠧ 123번 MR 로그인 경로 테스트  3m │
│   my-web-app-fe › gracious-franklin │ │   my-web-app-fe › gracious-franklin │
│   ↳ Bash  pnpm test --run           │ │   ↳ apply_patch  src/auth/…         │
│ ⠼ 진행 상황 대시보드              2m │ │ 응답 없음                           │
│   ai-status                         │ │ ◌ API 타입 정리           22m 조용 │
│   ↳ Write  DESIGN.md                │ │   my-admin-web-app › main           │
│ 완료 · 확인 전                      │ │ 대기                                │
│ ✓ Dashboard card hover 모션 수정 방금│ │ ○ 상태 확인                    13m │
│ 대기                                │ │ ○ 빌드 경고 정리                2h │
│ ○ 알림센터 필터링 고도화         14m │ │                                     │
╰─────────────────────────────────────╯ ╰─────────────────────────────────────╯
 ▲ gracious-franklin 워크트리에서 Claude Code와 Codex가 동시에 작업 중
 tab 패널 전환  ↑↓ 선택  enter 확인  o 폴더 열기  p 프로젝트별 보기  q 종료
```

- **도구 구분**: 패널 테두리·헤더 색을 도구별로 고정한다(Claude Code = 주황 계열, Codex = 청록 계열). 마지막 동작 줄(`↳`)도 같은 색이라 패널 밖으로 나와도 어느 도구인지 보인다.
- **상태 구분**: 실행 중은 회전 스피너(⠋⠙⠹…) + 초록, 완료·확인 전은 노란 배경으로 강조, 대기는 흐린 글씨, Codex 응답 없음은 `◌`.
- 각 항목은 3줄: ① 상태·제목·경과 시간 ② 프로젝트 › 브랜치/워크트리 ③ 마지막 동작(실행 중일 때만). 대기 항목은 1줄로 접는다.
- 패널 안 정렬: 실행 중 → 완료(미확인) → 응답 없음 → 대기, 같은 섹션은 최근 활동 순. 기본은 최근 24시간, `a`로 전체.
- 같은 워크트리에서 두 도구가 동시에 실행 중이면 하단 경고 줄을 띄운다.
- `p`: 프로젝트별 보기로 전환(행 = 프로젝트, 열 = 도구). 도구 구분 색은 그대로 유지.
- 터미널 폭이 100칸 미만이면 두 패널을 위아래로 쌓는다(Claude Code 위, Codex 아래).

## 6. 단계별 계획

1. **TUI MVP** — 두 어댑터 + 목록 화면 + 실행/완료/대기 상태. 터미널 탭 하나에 띄워 두고 쓴다.
2. **알림·메뉴바** — 실행 → 완료 전환 시 macOS 알림(`osascript` 또는 `terminal-notifier`). SwiftBar 플러그인이 `ai-status --json`을 호출해 메뉴바에 `●2 ✓1` 표시.
3. **정확도 보강(필요할 때만)** — Claude Code `Notification`/`Stop` 훅으로 "권한 승인 대기"를 `~/.ai-status/events.jsonl`에 기록해 `waiting` 상태를 정확히 잡는다. Codex의 `notify`는 이미 Computer Use 클라이언트가 쓰고 있어서, 손대려면 원래 명령을 그대로 호출하는 래퍼로 감싸야 한다 — 그래서 마지막 순서로 미룬다.

## 7. 실행·접근 (Ghostty 1.4 기준)

- 설치: `pnpm build` 후 `/opt/homebrew/bin/ai-status` 실행 스크립트(`exec node $HOME/ai-status/dist/cli.js "$@"`)로 어디서든 `ai-status`. nvm으로 Node 버전을 바꿔도 PATH에서 빠지지 않게 nvm 폴더 대신 이 위치를 쓴다. 지우려면 그 파일만 삭제.
- **기본 — Quick Terminal 상주**: Ghostty 설정에 `keybind = global:cmd+grave_accent=toggle_quick_terminal` 추가(손쉬운 사용 권한 필요). 단축키로 위에서 내려오는 터미널을 열고 `ai-status`를 한 번 실행해 두면, 이후 단축키는 숨김/표시만 하고 대시보드는 그 안에서 계속 돈다. Quick Terminal에는 시작 명령 설정이 없어서 Ghostty를 재시작하면 한 번 다시 실행해야 한다.
- **보조 — `ai-status open`**: Ghostty AppleScript(1.4의 `new window with configuration {command: …}`)로 대시보드 전용 창을 연다. 이미 열린 창이 있으면 새로 만들지 않고 그 창을 앞으로 가져온다(TUI가 창 제목을 `ai-status`로 설정해 식별). 2단계 메뉴바의 "대시보드 열기"와 Raycast에서 이 명령을 호출한다.

## 8. 위험과 대응

| 위험 | 대응 |
|---|---|
| 두 도구 업데이트로 파일 형식 변경 | 어댑터에서 모르는 필드는 무시, 파싱 실패 시 해당 행에 "형식 확인 필요" 표시하고 나머지는 계속 동작 |
| Codex 실행 중 판정이 추정 | `stale` 상태로 불확실함을 화면에 드러냄 |
| 큰 jsonl 반복 읽기 비용 | offset 기반 증분 tail |
| 트랜스크립트에 민감한 내용 | 로컬에서만 읽고 외부 전송 없음. `lastAction`은 도구 이름+짧은 인자만 |

## 9. 구현 현황 (2026-11-27)

- **표시 범위**: 대시보드와 메뉴바 모두 진행 중(실행 중·입력 대기·응답 없음)과 완료(확인 전)만 보여준다. 대기(idle)·중단 세션은 숨긴다. 완료 항목은 확인(대시보드 enter, 메뉴에서 클릭, "모두 확인")하거나 12시간이 지나면 사라진다. 확인 기록은 `~/.ai-status/seen.json`을 대시보드·메뉴바가 같이 쓴다.
- **메뉴바 앱** (`menubar/main.swift`, AppKit, 외부 설치 없음)
  - 빌드·설치: `pnpm build:menubar` → `~/Applications/AI Status.app`(번들 ID `local.ai-status.menubar`, 애드혹 서명). 실행: `ai-status menubar`.
  - 구조: 앱이 `node dist/cli.js watch`를 자식으로 띄워 1.5초마다 JSON 한 줄을 받는다. 확인 처리는 자식의 표준 입력으로 `ack <key>` / `ackall`을 보낸다. 자식이 죽으면 3초 뒤 다시 띄운다.
  - 메뉴바 제목: `● 실행 수  ? 입력 대기 수  ✓ 완료 수`(0인 항목은 생략), 아무것도 없으면 `AI ○`.
  - 메뉴: Claude Code / Codex 구역, 항목 클릭 시 해당 앱(Claude·ChatGPT(Codex)·CLI면 Ghostty)을 앞으로 가져오고 완료면 확인 처리. 하단에 현황 창 열기(⌘O), 모두 확인, 대시보드 열기(⌘D), 알림 켜기/끄기, 현황 창 애니메이션 켜기/끄기, 로그인 시 자동 실행, 종료.
  - 알림: 상태가 완료 또는 입력 대기로 바뀌면 macOS 알림. 알림 권한이 없으면 보내지 않고 메뉴에 "알림 권한 꺼짐 — 시스템 설정 열기"를 보인다(AppleScript 알림은 Script Editor 이름으로 나가 누르면 Script Editor가 켜져서 쓰지 않는다). 알림을 누르면 항목 클릭과 같다.
  - Node 경로는 빌드 시점의 node로 고정되므로 nvm에서 그 버전을 지우면 다시 빌드한다.
- **현황 창** (`menubar/StatusWindow.swift`, SwiftUI): 메뉴의 "현황 창 열기"(⌘O), 또는 앱이 실행 중일 때 Finder·Spotlight·`ai-status menubar`로 다시 열면 뜬다. Claude Code / Codex 두 열에 진행 중·완료 작업을 카드로 보여준다(상태 배지, 왼쪽 상태 색 막대, 경과 시간, 프로젝트 › 브랜치, 마지막 동작·완료 메시지 두 줄). 카드 클릭은 메뉴 항목 클릭과 같고, 우클릭으로 폴더 열기·확인. 창 크기·위치는 기억한다. 명령줄 도구(CLT)에는 SwiftUI 매크로 플러그인이 없어 `@State`를 쓰지 않고 상태를 `StatusModel`에 둔다.
- **로그인 시 자동 실행**: 애드혹 서명 앱은 `SMAppService` 등록이 막힐 수 있어 `~/Library/LaunchAgents/local.ai-status.menubar.plist`(`open -g -b local.ai-status.menubar`, `RunAtLoad`)로 한다. 메뉴의 체크 항목이 이 파일을 만들고 지운다.
- **현황 창 디자인 (다크 전용)**: 참고한 방향은 Linear·Vercel·Raycast 계열 다크 UI — 거의 검은 캔버스(#07080C)에 옅은 점 격자, 뒤쪽 오로라 글로우 3색(Claude 코랄 #FF7A4D · Codex 청록 #2DD4BF · 보라 #8B5CF6)은 배경에만, 패널·카드는 차분한 반투명 면 + 위쪽이 밝은 그라데이션 테두리. 색은 상태에만 쓴다(실행 #34D399 · 입력 대기 #FB7185 · 완료 #FBBF24). 진행 중 카드는 1.6초 주기 테두리 맥박, 회전 링, 아래쪽 빛줄기.
- **애니메이션 비용**: SwiftUI `TimelineView`로 매 프레임 그리면 CPU 15~25%를 써서, 움직이는 부분(회전 링·빛줄기·테두리 맥박)은 Core Animation 레이어(`SpinnerRingView`·`ShimmerBarView`·`BorderPulseView`)로 바꿨다 → 창을 띄워 둔 상태에서 CPU 약 0~3%. 창이 가려지면 멈추고, 손쉬운 사용 '동작 줄이기'나 메뉴 설정으로 끌 수 있다.
- **세션으로 정확히 이동** (카드·메뉴 항목·알림 클릭)
  - Claude Code 데스크톱: 세션 파일의 `hostSessionId`(`local_…`)로 `claude://code/continue?session=local_…` 딥링크를 연다(Claude 앱 코드에서 확인한 형식: `^local_[A-Za-z0-9-]{1,64}$`).
  - Codex 데스크톱: `codex://threads/<스레드 ID>`(rollout 파일의 ID).
  - CLI(Ghostty): Claude는 세션 pid → `ps`로 tty, Codex CLI는 같은 cwd에서 도는 `codex` 프로세스의 tty를 찾아 Ghostty AppleScript로 `tty`가 같은 터미널에 `focus`. 처음 한 번 macOS가 Ghostty 제어 허용을 묻는다(`NSAppleEventsUsageDescription`). 못 찾으면 Ghostty만 앞으로.
  - 딥링크 형식은 두 앱의 공개 문서가 아니라 앱 내부 코드에서 확인한 것이라 앱 업데이트로 바뀔 수 있다. 실패하면 앱을 앞으로 가져오는 동작으로 떨어진다.
- **내린 명령과 결과 요약** (LLM 호출 없이 규칙으로 뽑음)
  - 명령(`prompt`): Claude는 대화 기록에서 사람이 입력한 마지막 `user` 메시지(도구 결과·`isMeta`·`<…>` 주입·`[Image…]` 제외), Codex는 rollout의 `item_completed` `UserMessage`(없으면 `~/.codex/history.jsonl`). 끝부분 2MB에 없으면 파일 전체를 한 번만 다시 찾는다. 첫 줄만, 인용(`>`) 줄은 건너뛰고 70자로 자른다.
  - 결과 요약(`summary`): 최종 답변의 첫 "제대로 된 문장" — 코드 블록·제목·목록 기호·표·"좋습니다." 같은 군말·콜론으로 끝나는 도입문을 건너뛴다. 90자로 자른다.
  - 표시: 진행 중 카드 `“명령” 진행 중`(입력 대기면 `답변 기다리는 중`) + 작게 마지막 도구 동작, 완료 카드 흐린 `“명령”` 아래 굵게 `↳ 결과 요약`. 메뉴 항목 부제목·완료 알림 본문·터미널 대시보드도 같은 값을 쓴다.
- **AI 요약** (`src/summarizer.ts`, `@anthropic-ai/sdk`)
  - 진행 중·완료로 화면에 보이는 세션만 요약한다. 명령 요약(`prompt`, 25자 이내 명사형)과 완료 결과 요약(`summary`, 45자 이내 한 문장, 사용자 지시를 맥락으로 함께 보냄).
  - 모델: 코드 기본값은 `claude-opus-5-5`, 이 Mac은 `~/.ai-status/config.json`에서 `claude-haiku-5-5`로 쓴다(`{"enabled": false}`면 끔, 바꾼 뒤 메뉴바 앱 재시작). effort `low`. 서버 측 거절 대체(`server-side-fallback-2026-07-01`, `fallbacks: "default"`)는 지원 모델(Fable 5.2/5.1, Opus 5.5/5, Sonnet 5.5)에만 보내고 Haiku 5.5에는 보내지 않는다(지원하지 않음). 거절되면 그 글은 규칙 요약으로 남는다.
  - API 키: `ANTHROPIC_API_KEY` 또는 macOS 키체인(서비스 `ai-status`, 계정 `anthropic`). `ai-status ai-key`로 등록(입력값은 `security`가 직접 받아 화면·셸 기록에 남지 않음), `--remove`로 삭제. 키가 없으면 1분마다 다시 확인한다.
  - API는 메뉴바 앱의 `watch` 프로세스만 부른다. 결과는 `~/.ai-status/summaries.json`(모델+글 해시 키)에 저장해 터미널 대시보드·`--json`이 같이 읽는다. 요약이 오기 전이나 실패하면 규칙 기반 요약을 보여 준다. 입력은 앞 6000자까지 보낸다.
  - 메뉴에 `AI 요약: 켜짐 / 꺼짐 / 오류` 상태를 보여 준다.
  - **현재 상태(2026-11-27)**: API 키를 받을 수 없어 꺼 둠(`~/.ai-status/config.json`의 `"enabled": false`). 꺼져 있으면 키 확인도, API 호출도 하지 않고 메뉴에도 AI 항목이 보이지 않는다. 화면은 규칙 기반 요약을 쓴다. 나중에 키가 생기면 `"enabled": false`를 지우고 `ai-status ai-key`로 키를 등록한 뒤 메뉴바 앱을 재시작하면 된다.
- **원래 명령 보여 주기(AI 없이)**: 세션마다 최근 프롬프트 6개를 기억한다. 마지막 입력이 짧은 대답(한 줄이고 6자 이하이거나, 20자 이하이면서 "응·ㅇㅇ·네·진행·계속·좋아·해줘…"로 시작)이면 그 전의 제대로 된 명령을 보여 주고 짧은 대답은 `· 응, 진행해`처럼 뒤에 흐리게 붙인다. "Open으로 바꿔줘"처럼 짧아도 완결된 명령은 그대로 둔다. 짧은 대답만 있으면 파일 전체에서 한 번 더 찾는다. 명령은 인용 줄을 뺀 앞 줄들을 이어 140자(두 줄)까지, 카드·메뉴 항목에 마우스를 올리면 전체 명령과 마지막 답변을 보여 준다.
- **앱 아이콘**: `menubar/icon/make-icon.swift`가 현황 창 로고와 같은 디자인(거의 검은 바탕 + 코랄·청록·보라 오로라, 흰 심장 박동선, 실행(초록)·완료(노랑) 점)을 1024px로 그리고, `build-icon.sh`가 모든 크기로 줄여 `AppIcon.icns`를 만든다. `build.sh`가 앱 묶음의 `Resources`에 복사하고 `CFBundleIconFile`로 지정한다(아이콘을 바꾸려면 `AppIcon.icns`를 지우고 다시 빌드).
- **메뉴바 표시**: 노치 오른쪽 공간(이 MacBook은 약 663pt)이 좁아 `●2 ✓3`처럼 최소 폭으로 그린다. 공간이 모자라면 macOS가 표시를 숨기고 메뉴바 정리 앱(Thaw)의 이동도 되돌린다. 지금은 Thaw 숨김 구역에 두고 알림·현황 창(Spotlight "AI Status" 또는 `ai-status menubar`)으로 쓴다.

## 10. 오케스트레이션: 구현 → 교차 리뷰 (`ai-status flow review`)

관찰만 하던 AI Status에 처음으로 **일을 시키는** 기능을 붙였다. 첫 흐름은 "Claude가 구현 → Codex가 리뷰 → Claude가 반영 → 사람이 승인"이다.

- **코드**: `src/flow/agents.ts`(두 CLI 헤드리스 실행·이벤트 파싱), `src/flow/review-flow.ts`(흐름), `src/flow/cli.ts`(`flow review|list|show|discard`).
- **격리**: 저장소의 마지막 커밋(HEAD)에서 `~/.ai-status/worktrees/<프로젝트>/<ID>` 워크트리와 `ai-flow/<ID>` 브랜치를 새로 만든다. 원래 폴더와 커밋하지 않은 변경은 건드리지 않는다(그래서 그 변경은 흐름에 포함되지 않는다). 현황 화면은 이 경로를 `<프로젝트> · <ID>` 워크트리로 표시한다.
- **구현·반영(Claude)**: `claude -p … --output-format stream-json --verbose --permission-mode dontAsk`. 확인 창이 없으므로 허용 목록(파일 읽기·수정 도구, `git status/diff/log/show`, `ls`, `pnpm test/lint/typecheck/build`, `npx tsc`, `node --test` 등)만 실행되고 나머지는 바로 거부된다. `acceptEdits`는 목록 밖 명령마다 승인을 5분 기다렸다가 거부해서(실측 311초 vs `dontAsk` 9초) 쓰지 않는다. `git push/commit/reset/checkout/switch/rebase/merge/branch -D/worktree`, `rm -rf`는 항상 막는다. 추가 허용은 `--allow "Bash(…)"`. 반영은 같은 세션에 `--resume`으로 이어서 지시한다.
- **리뷰(Codex)**: `codex exec --json -s read-only -C <워크트리> --output-schema <스키마> -o <결과 파일>`. 읽기 전용 샌드박스라 파일을 고칠 수 없다. 결과는 `{verdict: pass|changes, summary, issues[{severity: blocker|major|minor, file, line, problem, suggestion}]}` 형식으로 강제한다. 새 파일도 `git diff`에 보이도록 리뷰 전에 `git add --intent-to-add --all`(내용은 스테이징하지 않음)을 한다. 2회차부터는 지난 지적을 함께 주고 반영 여부도 보게 한다.
- **리뷰 기준**: 요청 범위와 실제로 일어날 법한 사용으로 판단한다. 요청에 없는 극단적 경우(부동소수점 최댓값·오버플로 등)와 요청 밖 개선은 minor. 이 기준이 없을 때 Codex가 `Number.MAX_VALUE` 같은 경우를 매 회차 새 major로 올려 반영 횟수를 다 썼다.
- **멈추는 조건**: blocker·major가 없으면 통과(minor만 남으면 통과로 보고 끝낸다 — 사소한 지적으로 끝없이 도는 것을 막음). 반영은 최대 `--rounds`번(기본 2). 다 써도 남으면 그대로 승인 대기.
- **끝**: 커밋·push·병합하지 않고 `awaiting_approval`(승인 대기)로 멈춘다. 변경 보기 명령과 워크트리 경로를 출력한다. 필요 없으면 `ai-status flow discard <ID>`로 워크트리와 브랜치를 지운다.
- **기록**: `~/.ai-status/flows/<ID>/state.json`(단계·회차·리뷰·로그), 원본 이벤트 `claude-implement.jsonl`, `codex-review-N.jsonl`, `review-N.json`. Ctrl+C로 중단하면 자식 프로세스를 끝내고 상태를 `stopped`로 남긴다.
- **로그인**: Claude 데스크톱 앱과 터미널 `claude` CLI는 로그인이 따로다. CLI가 로그인돼 있지 않으면 구현 단계가 `Not logged in`으로 실패하므로 `claude auth login`으로 한 번 로그인한다. Codex CLI는 ChatGPT 로그인을 그대로 쓴다.
- **확인 결과(2026-12-02)**: 실습 저장소(`calc.js`에 average 추가·0 나누기 예외)로 끝까지 실행. 첫 시도는 18분·약 $1.39(승인 5분 대기 3번 + 극단값 지적으로 반영 2회 소진). `dontAsk`와 리뷰 기준을 넣은 뒤 46초, 리뷰 1회차 통과. Claude CLI는 Ghostty 기본 Node(v22.23.4)에 설치·로그인해야 한다(데스크톱 앱 로그인과 별개).
- **현황 창 표시(모든 저장소)**: `watch` 스냅샷에 `flows`(`flowSummaries()`)를 넣고, 현황 창 위쪽 '오케스트레이션' 줄에 저장소와 상관없이 모든 흐름을 카드로 보인다. 진행 중이거나, 숨기지 않았고 3일 안에 움직인 흐름만. 카드: 상태(진행 중·승인 대기·실패·중단), 프로젝트, 지시, 단계 칩(구현 → 리뷰 N회 → 반영 → 승인), 진행 중이면 지금 동작(`activity`), 끝났으면 Codex 판정·요약·변경 통계. 클릭하면 Ghostty 새 창에서 `ai-status flow diff <ID>`(git diff, q로 닫기). 오른쪽 클릭: 폴더 열기, 목록에서 숨기기(`flow-hide`), 워크트리와 브랜치 지우기(확인 창 후 `flow discard`).
- 흐름이 띄운 Claude·Codex 세션(cwd가 `~/.ai-status/worktrees/` 아래)은 흐름 카드에 같이 보이므로 Claude Code·Codex 열에서는 뺀다.
- 흐름 상태에 실행 프로세스 `pid`를 남겨, 진행 중인데 프로세스가 없으면(터미널을 닫음) '중단'으로 보인다.
- **현황 창에서 시작(입력칸)**: 오케스트레이션 줄 맨 위 `[저장소 ▾] [할 일] [보내기]`. Enter나 보내기를 누르면 메뉴바 앱이 `ai-status flow review "<할 일>" --repo <저장소> --detach`를 실행한다. `--detach`는 흐름 ID와 폴더를 먼저 만들고 같은 명령을 분리된 백그라운드 프로세스로 다시 띄운 뒤 바로 돌아온다(출력은 `~/.ai-status/flows/<ID>/output.log`). 메뉴바 앱이 꺼져도 흐름은 계속 돈다.
- **저장소 목록**(`src/repos.ts`): 최근 Claude·Codex 세션의 cwd와 흐름 저장소를 메인 저장소(`git rev-parse --git-common-dir`, 워크트리는 원래 저장소로)로 바꿔 `~/.ai-status/repos.json`에 마지막 사용 시각과 함께 쌓는다(최대 20개, 최근 순). 처음에는 `~/.claude.json`의 projects와 `~/.codex/config.toml`의 `[projects."…"]`로 채운다(최근도는 `.git` 수정 시각).
- **PATH**: 메뉴바 앱에서 띄운 프로세스는 PATH가 짧아 nvm에 설치한 `claude`를 못 찾으므로, 앱과 흐름 실행기 모두 지금 Node의 bin 폴더를 PATH 앞에 붙인다.
- **다음 단계 후보**: 승인 시 커밋·MR 생성 같은 승인 관문, 여러 줄 입력, "같은 일 비교" 흐름.

## 11. 채팅 앱: Claude Code·Codex와 대화하고 넘기기

AI Status 창을 Claude 데스크톱 같은 채팅 앱으로 바꿨다. 왼쪽 사이드바에 대화·오케스트레이션·다른 앱 세션, 가운데 대화, 아래 입력칸(에이전트·권한 선택), 위쪽 "넘기기" 버튼.

- **구조**
  - `ai-status serve`(`src/server.ts`): 메뉴바 앱이 자식 프로세스로 띄운다. 표준 출력은 예전 `watch`와 같은 스냅샷(메뉴·알림용)에 `{"action": "focus" | "chatDone", …}` 줄이 더해진다. 동시에 `127.0.0.1:47821`에 HTTP 서버를 열어 채팅 화면(`web/dist`)과 API, 실시간 이벤트(SSE `/api/events`)를 내보낸다.
  - 채팅 화면(`web/`): React 19 + Vite, 답변은 `react-markdown` + `remark-gfm`(원본 HTML은 그리지 않음). 빌드 결과 약 410KB(gzip 130KB).
  - 창(`menubar/WebWindow.swift`): macOS 기본 웹 엔진 WKWebView로 화면을 띄운다(Electron이 아니라 앱 크기는 거의 그대로). 창이 열려 있으면 Dock·⌘Tab에 보이고, 닫으면 다시 메뉴바 앱. 앱 밖 링크는 기본 브라우저로, `confirm()`은 macOS 대화 상자로. 편집 메뉴(⌘C·⌘V·⌘Z), 보기 → 새로 고침(⌘R), 보기 → 예전 현황 창.
- **보안**: 다른 웹사이트가 로컬 서버로 요청을 보내 에이전트를 움직이지 못하게 127.0.0.1에만 열고, Host 헤더를 확인하고(DNS 재바인딩 방지), Origin이 있으면 자기 주소인지 보고, 모든 API에 앱이 켤 때마다 새로 만드는 무작위 토큰(`x-ai-status-token`, SSE는 `?t=`)을 요구한다. 폴더 열기는 알려진 경로(저장소·대화·흐름)만.
- **채팅 엔진**(`src/chat/engine.ts`): 대화는 `~/.ai-status/chats/<ID>.json`. 한 턴마다 CLI를 헤드리스로 실행한다.
  - Claude: `claude -p … --output-format stream-json --verbose --include-partial-messages [--resume <세션>]`. 글은 `text_delta` 조각으로 실시간 표시, 도구 사용은 `assistant` 메시지의 `tool_use`로. 하위 에이전트(`parent_tool_use_id`) 내부 대화는 넣지 않는다.
  - Codex: `codex exec --json --skip-git-repo-check -c sandbox_mode="…" -C <폴더>` / 이어서는 `codex exec resume … <스레드>`. `command_execution`·`file_change`·`agent_message` 항목을 표시.
  - 대화마다 에이전트별 세션(`claudeSession`, `codexThread`)을 기억해 이어서 말하면 그 에이전트가 앞 대화를 기억한다.
  - 권한 단계: 읽기 전용(Claude는 읽기 도구·git 읽기만 / Codex `read-only`), 수정 허용(흐름과 같은 허용 목록 + push·commit·reset 등 금지 / Codex `workspace-write`), 전체 허용(Claude `bypassPermissions` / Codex `danger-full-access`). Claude는 `dontAsk`로 목록 밖 명령을 바로 거부한다.
- **넘기기**: "○○에게 넘기기" → 덧붙일 말(선택) + "리뷰 요청" 또는 "이어서 작업". 최근 사용자 요청 3개, 앞 에이전트의 마지막 답변(5000자까지), `git status --short`, `git diff --stat HEAD`를 묶은 지시문으로 다른 에이전트의 턴을 시작한다. 리뷰 요청은 항상 읽기 전용으로 돌리고 "꼭 고칠 것/사소함"으로 정리하게 한다. 대화에는 넘김 표시줄이 남고 눌러서 실제 지시문을 볼 수 있다. 넘긴 뒤 입력칸은 받은 에이전트로 바뀐다.
- **다른 앱 세션 이어받기**: 사이드바 "다른 앱에서 진행 중"을 누르면 그 세션의 지난 대화(사용자 말·에이전트 글·도구 이름, 최근 60개)를 가져와 대화로 연다(`src/chat/history.ts`). 같은 세션 ID로 이어서 말할 수 있다. 원래 앱에서 아직 실행 중이면 두 곳에서 동시에 쓰지 않도록 입력을 막는다. 원래 앱에서 열기(↗)는 메뉴바 앱의 기존 이동 기능을 쓴다. 원래 앱(Claude 데스크톱·Codex 앱) 화면은 새로 고침 전까지 여기서 보낸 말이 안 보일 수 있다.
- **새 채팅**: 저장소(최근 순) + 에이전트 + 권한을 고르고 첫 말을 보내면 대화가 생긴다. "자동 교차 리뷰"를 켜면 대화 대신 10장의 흐름(`flow review --detach`)으로 시작한다.
- **입력**: Enter 보내기, Shift+Enter 줄바꿈. 한글 조합 중 Enter(`isComposing`, keyCode 229)는 보내지 않는다.
- **알림**: 채팅 답변이 끝났는데 채팅 창을 보고 있지 않으면 "✓ Claude Code 답변 완료" 알림. 누르면 창이 열리고 그 대화로 간다.
- **확인 결과(2026-12-02)**: Chrome(개발용 서버)에서 새 채팅 → Claude 답변 실시간 표시(표·도구 줄·비용) → Codex에게 리뷰 요청 넘기기 → Codex가 이어서 대답(이전 대화 기억) → 다른 앱 Codex 세션 이어받기까지 확인. 앱 창(WKWebView)에서 화면 표시 확인. 한글 IME 실제 입력은 자동화 도구가 조합 없이 글자를 넣어 확인하지 못했다.
- **다음 단계 후보**: 명령마다 승인 창(Claude `--permission-prompt-tool`, Codex app-server 승인), 대화 안에서 자동 리뷰 루프, 예전 SwiftUI 현황 창 코드 정리.
- **감성·모션(2026-12-02)**: 레퍼런스는 Apple Intelligence 가장자리 빛(답변 중 입력칸의 무지개 테두리), Gemini 계열 그라데이션(오로라 배경·"생각하는 중" 반짝임), Linear·Raycast의 어두운 유리 패널(사이드바·머리·입력칸·메뉴). 모션 도감 패턴: 생각 중 표시(ai1)·스트리밍 답변(ai2)·에이전트 단계(ai9)·순차 등장(mo5, 대화를 열 때 아래쪽 9개까지 40ms 간격)·블러 인(tx9, 메시지·첫 화면 제목)·글래스모피즘(st4). 넘기기는 보내는 쪽 색 → 받는 쪽 색으로 빛줄기가 지나가고 알약이 튀어나온다. 에이전트 토글은 선택 알약이 미끄러진다. `prefers-reduced-motion`이면 모두 짧은 페이드로.
- **모션 성능 규칙**: 늘 도는 움직임은 `transform`·`opacity`만(오로라 3개, 실행 중 맥박 점). 매 프레임 다시 그려야 하는 움직임(`--angle` 회전 테두리, `background-clip: text` 그라데이션, 그림자 맥박)은 답변 중이거나 한 번만 돌린다. 측정: 첫 화면 제목의 계속 흐르는 글자 그라데이션 하나가 웹 화면 CPU 12%를 써서 한 번만 흐르게 바꿨고, 창을 띄워 둔 채 웹 화면 CPU는 0.3%.
- **"/" 스킬 자동완성**: 입력칸 첫 단어가 `/…`(또는 `$…`)이면 고른 에이전트의 스킬 목록을 위로 띄운다(↑↓·Enter/Tab·Esc). 고르면 Claude는 `/이름 `, Codex는 `$이름 `을 넣는다. 두 방식 모두 헤드리스 실행에서 스킬이 바로 로드되는 것을 확인했다(Claude `-p "/ui-motion-catalog …"` 1턴, Codex `exec '$humanize-korean …'`).
  - 목록(`src/chat/skills.ts`, `GET /api/skills?agent=&cwd=`): Claude는 실행할 때 오는 init 이벤트의 `skills`(플러그인 스킬 포함 정확한 이름)를 `~/.ai-status/claude-skills.json`에 저장해 쓰고, 설명은 `~/.claude/skills`, 저장소 `.claude/skills`, `~/.claude/plugins/**/skills`의 SKILL.md 앞머리에서 찾는다(기본 내장 스킬은 설명 없음). Codex는 저장소 `.codex/skills`·`.agents/skills`, `~/.codex/skills`(`.system` 포함)를 훑는다. 60초 캐시.
  - 주의: `codex exec`는 표준 입력이 열려 있으면 거기서 내용을 더 기다린다. 앱은 표준 입력을 닫고(`stdio: ignore`) 실행하므로 해당 없음.
- **채팅 워크트리 스위치**: 새 채팅 입력칸 아래 작업 설정 줄(저장소 · 워크트리에서 작업 · 자동 교차 리뷰). 켜면 대화를 만들 때 `git worktree add -b ai-chat/<대화ID> ~/.ai-status/worktrees/<프로젝트>/<대화ID> HEAD`로 대화 전용 작업 공간을 만들고, 이후 모든 턴(넘기기 포함)을 그 안에서 실행한다. 원래 폴더의 커밋하지 않은 변경은 포함되지 않는다는 안내를 대화 첫머리에 남긴다. 머리에 초록 브랜치 칩, 사이드바에 ⑂ 표시. 대화를 지울 때 워크트리·브랜치도 지울지 한 번 더 묻는다(`DELETE /api/chats/<ID>?worktree=1`). 스위치 상태는 기억한다. 확인: 실습 저장소에서 대화를 만들자 Claude가 `ai-chat/…` 브랜치에 있다고 답했고, 워크트리 포함 삭제 뒤 워크트리·브랜치가 남지 않았다.

- **메뉴바 표시(2026-12-02)**: 글자(`●2 ✓3`) 대신 그림으로 그린다. 진행 중(실행·입력 대기·응답 없음)이 없으면 심장 박동 아이콘(`waveform.path.ecg`)만, 있으면 아이콘 뒤에 에이전트 색 점과 개수(Claude 코랄, Codex 청록). 완료는 표시하지 않는다. 아이콘·숫자는 그리는 시점의 메뉴바 글자색(`labelColor`)으로 그려 라이트·다크에 맞춘다. 개수가 바뀔 때만 다시 그린다(Thaw 위치 되돌림 방지).
- **하위 세션·하위 대화(2026-12-02)**
  - Claude 데스크톱 하위 세션: 데스크톱 앱이 세션마다 남기는 기록(`~/Library/Application Support/Claude/claude-code-sessions/<계정>/<조직>/local_*.json`)의 `spawnedFrom.sessionId`로 부모를 찾는다(`src/adapters/claudeDesktop.ts`, 5초마다 다시 훑고 바뀐 파일만 다시 읽음). 세션에 `parentKey`(부모가 목록에 있을 때)와 `parentTitle`을 붙여 사이드바에서 부모 밑에 들여쓰고 가지 선을 그린다. 부모가 목록에 없으면 "↳ ○○의 하위 세션"을 한 줄로. 앱 내부 파일이라 형식이 바뀌면 관계 없이 나란히 보인다(읽기만 함).
  - AI Status 하위 대화: 대화 머리 "⑂ 하위 대화" → 맡길 일 + 에이전트 + 워크트리 스위치(기본 켬). `POST /api/chats/<부모>/spawn`. 같은 폴더면 부모의 그 에이전트 세션을 갈라 시작(Claude `--resume <부모> --fork-session`, Codex `codex exec fork <부모>` — 첫 턴만)해 전체 맥락을 이어받고, 워크트리면 부모 대화의 최근 요청 3개·마지막 답변 요약을 지시문 앞에 붙인다(다른 폴더로 세션을 옮겨 이어가는 건 보장되지 않아서). 부모 대화에 "하위 대화" 카드를 하나 남기고 하위 대화의 답변이 끝날 때마다 같은 카드를 고쳐 쓴다(상태·결과 요약·열기). 사이드바에서 부모 밑에 들여쓰기, 하위 대화 머리에 "↰ 부모 제목" 링크.
  - 확인: 실습 대화에서 Claude 하위 대화(같은 폴더)는 새 세션으로 갈라져 파일을 다시 읽지 않고 앞 맥락을 기억했고, Codex 하위 대화(워크트리)는 `ai-chat/…` 브랜치에서 부모 요약을 바탕으로 답했다. 부모 대화에 두 카드가 "완료"로 남았다.
- **코드 박스(`web/src/CodeBlock.tsx`)**: 답변의 ``` 블록을 머리 줄(언어 점·이름, 줄 수, 줄바꿈, 복사) + 본문으로 그린다. 마크다운(```md 또는 표시 없이 제목+목록/굵은 글씨가 섞인 글)은 렌더링한 미리보기가 기본이고 원문으로 바꿀 수 있으며 복사는 항상 원문(MR 댓글에 그대로 붙여 넣기용). 글·로그·마크다운 원문은 줄바꿈해 가로 스크롤 없이, 코드는 highlight.js(자주 쓰는 13개 언어만 등록, 화면 파일 +약 100KB)로 문법 강조. 30줄이 넘으면 접고 "펼치기". 복사는 클립보드 API, 막히면 textarea+execCommand.

## 12. 이름: Pulse (2026-12-02)

앱 이름을 AI Status에서 **Pulse**로 바꿨다(심장 박동 아이콘과 "어디서 뭐가 도는지" 살아 있는 상태를 보는 앱이라는 뜻). 화면에 보이는 이름(메뉴바 툴팁·메뉴, 창 제목, 사이드바 로고, Spotlight·Finder의 `~/Applications/Pulse.app`)만 바꾸고, 안쪽 이름은 그대로 둔다:
- 앱 ID `local.ai-status.menubar`: 바꾸면 알림 권한을 다시 받아야 하고, 로그인 자동 실행(LaunchAgent는 `open -g -b <앱 ID>`)·Thaw 위치가 다른 앱으로 인식된다.
- 터미널 명령 `ai-status`, 데이터 폴더 `~/.ai-status`, 저장소 폴더 이름.
- 예전 `~/Applications/AI Status.app`은 휴지통으로 옮겼다(같은 앱 ID가 두 개 있으면 macOS가 엉뚱한 쪽을 열 수 있어서).
- **Pulse 아이콘**: `menubar/icon/make-icon.swift`를 다시 그렸다. 어두운 유리 바탕 + 코랄(Claude)→분홍→보라→청록(Codex) 그라데이션 맥박선(번짐·흰 하이라이트), 가장 높은 꼭짓점에서 퍼지는 보라 물결 고리 3개, 선 끝의 청록 "살아 있는 점". 사이드바 로고도 같은 모양(SVG)으로.
- **모델 고르기**: 입력칸에 에이전트별 모델 드롭다운(`GET /api/models`, `src/chat/models.ts`). Claude는 `--model` 별칭(기본·fable·opus·sonnet·haiku), Codex는 `~/.codex/models_cache.json`에서 목록에 보이는 모델(`-m`, 기본은 config.toml의 model). 대화마다 에이전트별 선택을 기억하고(`chat.models`), 새 채팅은 마지막 선택을 기억한다. 넘기기·하위 대화도 받는 쪽 에이전트의 선택을 쓴다. 답변 아래에 실제 답한 모델을 표시(Claude는 init 이벤트의 model). 모델 값은 명령 인자로 넘어가므로 서버에서 `[A-Za-z0-9._:-]{0,64}`만 받는다. 확인: Haiku를 고르자 `claude-haiku-5-5`가 답했다.
- **보관·지우기**: 사이드바 대화 줄에 마우스를 올리면 보관(상자)·지우기(휴지통) 버튼. 보관한 대화는 맨 아래 "보관함 N"(접기·펼치기)으로 가고 같은 버튼으로 꺼낸다(기록·워크트리는 그대로). 보관한 대화에 다시 말하면 목록으로 돌아온다. 지우기는 확인 후, 워크트리 대화면 워크트리·브랜치도 지울지 한 번 더 묻는다.
- **사용량 화면(2026-12-02)**: 사이드바 맨 아래 미니 막대(에이전트별로 가장 빠듯한 한도 %, 누르면 사용량 화면) + 사용량 화면(`web/src/UsageView.tsx`, `GET /api/usage[?refresh=1]`, `src/usage.ts`).
  - Claude Code: `claude -p "/usage" --output-format json` — 모델을 부르지 않는 내장 명령이라 비용 0(결과 `total_cost_usd: 0`, `num_turns: 0`). 글로 된 결과에서 "Current session"(5시간)·"Current week (all models)"·"Current week (<모델>)"의 %와 초기화 시각("Dec 2 at 4:40pm")을 읽고, "What's contributing" 아래 구간(최근 24시간·7일)별 요약과 항목을 읽는다. 자주 나오는 영어 문구는 화면에서 우리말로 바꾼다. 60초 캐시, "지금 다시 확인"은 새로. 실패하면 직전 값을 남긴다.
  - Codex: 따로 물어볼 명령이 없어 Codex가 세션 기록(rollout)의 `token_count` 이벤트에 남기는 `rate_limits`(primary/secondary의 used_percent·window_minutes·resets_at, plan_type, credits)를 최근 3일 폴더의 최신 파일에서 읽는다. "N분 전 기록"으로 기준 시각을 보여 준다.
  - Pulse에서 보낸 답변: 채팅 기록에서 오늘·7일 답변 수(에이전트별), Claude API 환산 비용, 7일 막대그래프.
  - 둥근 게이지 색: 60% 미만 에이전트 색, 60% 이상 노랑, 85% 이상 빨강.
- **흐름 숨기기·지우기**: 사이드바 오케스트레이션 줄에 마우스를 올리면 숨기기(눈 가림, 진행 중이 아닐 때)·지우기(휴지통) 버튼, 흐름 상세에도 "지우기". 지우기는 확인 창 뒤 `POST /api/flows/<ID>/discard` → `discardFlow()`(워크트리·`ai-flow/<ID>` 브랜치·기록 폴더 삭제, 진행 중이면 흐름 프로세스에 SIGINT 먼저). CLI `flow discard`도 같은 함수를 쓴다. 확인: 실습 흐름 하나를 지우자 워크트리·브랜치·기록이 모두 남지 않았다.
- **전체 탭 에이전트별 묶음**: 전체 탭에서 대화를 ✳ Claude Code · </> Codex · Claude + Codex(넘기기로 둘 다 쓴 대화) 묶음으로 나눈다. 하위 대화는 맨 위 부모의 묶음을 따른다. 묶음마다 머리(아이콘·이름·답변 중 수·개수, 눌러서 접기 — 상태 기억)와 은은한 배경색. 모든 대화 줄 왼쪽에 에이전트 색 막대(Claude 코랄, Codex 청록, 둘 다면 코랄→보라→청록)를 항상 보인다. Claude·Codex 필터 탭에서는 묶지 않고 한 목록.
- **Codex 스레드 잠김 처리**: Codex는 한 스레드에 쓰는 쪽을 하나만 허용한다. Codex 앱이 그 대화를 열어 두고 있으면(실행 중이 아니어도) `codex exec resume`이 `thread-store conflict: … already has an active writer`로 실패한다. 이 오류가 나면 실패한 답변 자리를 안내 문구로 바꾸고, 대화를 갈라(`codex exec fork <원래 스레드>`) 같은 지시로 한 번만 다시 보낸다. 이후로는 갈라진 새 스레드에 이어 쓴다(Codex 앱의 원래 대화에는 Pulse에서 보낸 말이 보이지 않음). 확인: Codex 앱이 열어 둔 스레드로 보내자 안내 → fork → 정상 답변.
  - 다른 방법(아직 안 씀): `codex queue --thread <ID> --message … --resume`은 Codex 앱이 돌리는 세션에 메시지를 넣어 같은 스레드에서 이어 가게 한다. 대신 답변은 Codex 앱이 실행하므로 Pulse는 세션 기록을 따라 읽어야 한다.
- **Claude 세션도 열려 있으면 갈라 이어가기**: Claude는 쓰기 잠금이 없어 같은 세션에 이어 쓸 수는 있지만, 그 세션을 연 쪽(데스크톱 앱·터미널의 claude)은 대화를 메모리에 들고 있어서 Pulse에서 한 말을 모른다(번갈아 쓰면 맥락이 어긋남). 그래서 Claude 턴을 시작할 때 `~/.claude/sessions/<pid>.json` 중 같은 세션 ID를 가진 살아 있는 프로세스(Pulse 자신의 프로세스 제외)가 있으면, 안내를 남기고 `--resume <원래> --fork-session`으로 갈라 새 세션으로 이어 간다. 확인: 데스크톱 앱이 열어 둔 "Stats" 세션으로 보내자 안내 → 새 세션(17625b93 → ce43f428)에서 정상 답변.
- **Chrome 제어 스위치(Claude)**: 입력칸에서 Claude를 골랐을 때 "Chrome" 스위치. 켜면 `--chrome`(Claude in Chrome 확장 연결)으로 실행하고 허용 목록에 Chrome 도구를 더한다 — 읽기 전용은 탭 보기·열기·이동·페이지 읽기·찾기·콘솔/네트워크 읽기만, 수정 허용은 `mcp__claude-in-chrome` 전부(클릭·입력 포함), 전체 허용은 원래 모두. 대화마다 기억(`chat.chrome`), 새 채팅은 항상 꺼진 채 시작. 넘기기·하위 대화도 따른다. 확인: 켜고 보내자 Claude가 `tabs_context_mcp`를 호출해 확장과 연결됨. Codex의 브라우저·컴퓨터 유즈와 두 도구의 데스크톱 컴퓨터 유즈는 각 데스크톱 앱 전용이라 헤드리스 실행에서는 쓸 수 없다.
- **버그 수정**: 대화를 지운 직후 저장 예약(0.4초 뒤 파일 쓰기)이 실행되면 파일이 되살아났다. 지울 때 예약을 취소하고, 저장 시점에 이미 지운 대화면 쓰지 않는다.
- **Codex 앱으로 보내기(2026-12-02)**: Codex 대화 입력칸의 "Codex 앱으로" 스위치. Pulse가 띄우는 `codex exec`는 Codex 앱이 자기 프로세스에만 넘겨주는 연결 정보가 없어 앱의 브라우저·Chrome·컴퓨터 유즈를 쓸 수 없다(앱이 켜져 있어도). 그래서 켜면 메시지를 그 스레드의 대기열에 넣고(`codex queue --thread <ID> --message …`, 데몬이 없어 `--resume`은 쓰지 않음) `open -g codex://threads/<ID>`로 앱이 그 대화를 열게 한다 → 앱이 대기 메시지를 직접 처리한다(실험으로 확인). Pulse는 그 스레드의 rollout을 끝부분부터 따라 읽어(`item_completed`의 AgentMessage·CommandExecution·McpToolCall, `function_call`의 title, `task_complete`/`turn_aborted`) 실시간으로 보여 준다. 스레드가 없으면(새 대화) `codex exec`로 짧게 하나 만든다. 모델·권한은 앱 설정을 따르고, 멈추기는 Pulse의 따라 읽기만 멈춘다. 10분 동안 앱이 시작하지 않으면 오류.
  - 앱 포커스: Codex 앱은 링크를 받으면 앞으로 나온다. 보내기 시작할 때 맨 앞이던 일반 앱(`lsappinfo`의 type=Foreground, Codex 앱 제외)을 기억해 15초 동안 지켜 `open -b`로 되돌린다(최선 노력 — 사용자가 그사이 다른 앱을 쓰면 정확히 확인하기 어려움).
  - 확인: 새 대화 첫 메시지(스레드 만들기 → 앱이 답 "5")와 이어지는 메시지(앱이 답 "6")가 정상. 테스트 스레드는 `codex archive`로 보관(앱이 열어 둔 것은 실패 — 앱에서 직접 보관).
- **폴더 없이 작업(2026-12-02)**: 새 채팅의 "어디서 작업할까요" 맨 위 "폴더 없이". 고르면 대화마다 빈 작업 공간 `~/.ai-status/scratch/<날짜>/<대화ID>`를 만들어 그 안에서 실행한다(프로젝트 이름 "빈 작업 공간", `chat.scratch`). git 저장소가 아니라 워크트리·자동 교차 리뷰 스위치는 숨기고, 하위 대화도 워크트리 없이 같은 공간을 쓴다. "/" 스킬 목록은 홈 기준(내 스킬만). 대화를 지울 때 작업 공간 폴더도 지울지 묻는다(같은 공간을 쓰는 다른 대화가 있으면 남김). 마지막에 고른 곳(폴더 없이 포함)을 기억한다. 확인: 만들기 → Claude가 그 경로에서 답함 → 지우기에서 폴더까지 삭제.
- 앱 창(WKWebView) 저장소를 `.nonPersistent()`에서 `.default()`로: 화면 설정(모델·필터·접힘·스위치)이 앱을 다시 켜도 남는다. 서버 토큰은 매번 주소로 새로 받는다.

## 13. 테마·보관함 일괄 삭제·답변만 남기기 (2026-12-02)

- **테마**(`web/src/themes/`): `<html data-theme>`로 색 토큰과 배경을 바꾼다. 사이드바 위쪽 팔레트 버튼 → 미리보기 카드로 고르기, 이 기기에 기억(`localStorage pulse-theme`).
  - 기본 · 오로라: 지금까지의 화면.
  - 크리스마스: 레퍼런스는 ASAP claude-code-themes의 xmas(MIT). 장면 그림(트리·눈사람·선물·가로등 벡터, 약 120KB)은 그대로 쓰고(저작권 표시 포함), 색은 그 테마의 값(바탕 #252427~#38373a, 글자 #f6f1e8·#d9d1c4·#b5ada1, 강조 금빛 #f2b25a, 빨강 #e8605b, 초록 #6fbf7f)을 우리 토큰에 맞췄다. 세 겹으로 내리는 눈은 점 무늬를 transform으로만 내리고(GPU), 아래에 쌓인 눈은 고정 그라데이션. 가운데는 어둡게 누르고 대화 영역 뒤에 옅은 유리판을 깔아 읽기 좋게. 제목 글자·답변 중 테두리·새 채팅 버튼은 빨강·금빛·초록. 동작 줄이기면 눈을 멈춘다.
- **보관함 일괄 삭제**: 보관함 머리에 마우스를 올리면 "모두 지우기" → 확인 → 워크트리·빈 작업 공간 폴더가 딸린 대화가 있으면 그 폴더도 지울지 한 번 더 묻는다(`POST /api/archive/purge {withFiles}`). 확인: 임시 홈 폴더에서 보관 2개·일반 1개 중 보관 2개와 그 작업 공간만 지워짐.
- **끝난 답변은 답만**: 답변이 끝나면 마지막 도구 사용 뒤의 글만 답변으로 보여 주고, 그 앞의 중간 메모("~확인해 볼게요")와 도구 사용은 "작업 과정 · 도구 N번 · 중간 메모 M개" 한 줄로 접는다(눌러서 펼침). 진행 중에는 지금처럼 흐르는 대로 보인다. 도구 뒤에 글이 없으면 마지막 글을 답변으로.
- **사이드바 접기**: 사이드바 머리(팔레트 버튼 옆)의 접기 버튼이나 ⌘B(또는 ⌘\)로 접고 편다. 접히면 그리드 왼쪽 칸이 0으로 줄고(0.36초) 사이드바는 흐려지며 왼쪽으로 빠진다. 본문 왼쪽 위에 "펼치기·새 채팅" 버튼이 떠 있고, 대화 머리 줄은 그 버튼만큼 오른쪽으로 비켜 준다. 접힘 상태는 기억(`localStorage side-hidden`). 접힌 채 화면 왼쪽 끝(10px 띠)이나 펼치기 버튼에 마우스를 올리면 목록이 본문 위로 미끄러져 나오고(본문은 밀리지 않음), 벗어나면 0.25초 뒤 들어간다. 이때 머리의 버튼은 "고정"(누르면 펼친 상태로). 숨어 있는 동안은 `inert`로 Tab 이동에서도 빠진다. 확인: 버튼·⌘B로 접기/펼치기, 왼쪽 끝·펼치기 버튼 호버로 엿보기 → 채팅 클릭 → 벗어나면 닫힘, 새로 고침 뒤 유지, 기본·크리스마스 테마에서 떠 있는 버튼 표시.
- **워크트리 브랜치 이름(2026-12-02)**: `ai-chat/<대화ID>` 대신 첫 메시지를 보고 `feature/…` 또는 `fix/…`로 짓는다(`src/chat/naming.ts`). 워크트리는 기다리지 않고 바로 임시 이름(낱말로 고른 종류 + 대화ID, 예: `fix/<대화ID>`)으로 만들고, 동시에 Claude Haiku에 짧게 물어(도구·MCP·설정·세션 기록 없이, 약 4초, 한 번 $0.0002 안팎) 받은 이름으로 `git branch -m` 한다. 같은 이름이 있으면 `-2`, `-3`…. 실패하면 임시 이름을 그대로 쓴다. 안내 줄은 "이름 정하는 중…" → 최종 이름으로 바뀐다. 확인: "비밀번호가 틀려도 넘어가는 버그 고쳐줘" → `fix/login-wrong-password-bypass`.
  - 함께 고친 버그: 대화를 지울 때 "워크트리도 지우기"를 브랜치가 있는지로만 판단해, 부모 워크트리를 함께 쓰는 하위 대화를 지우면 부모의 워크트리·브랜치까지 지울 수 있었다. 이제 그 대화를 위해 만든 폴더(`~/.ai-status/worktrees/<프로젝트>/<대화ID>`)일 때만 지운다(서버와 화면 모두). 확인: 하위 대화를 지워도 부모 워크트리가 남음.
- **오른쪽 작업 패널(2026-12-02)**: 대화 머리의 "작업 상태" 버튼으로 연다(열림·너비 기억, 왼쪽 끝을 끌어 320px~화면 65%). `GET /api/chats/<ID>/git` → `src/chat/gitStatus.ts`.
  - 브랜치 카드: 브랜치 이름(복사), "이 대화 전용 워크트리 / 원래 폴더에서 작업", 원격 추적 브랜치 대비 올릴·받을 커밋 수(없으면 "아직 원격에 없음"), 시작점(워크트리를 만든 커밋과 그때 브랜치 — `chat.base`에 기록, 예전 대화는 브랜치 reflog의 첫 항목), 마지막 커밋, 폴더(Finder로 열기).
  - 한눈에: 바뀐 파일 수, +/− 줄 수와 5칸 막대, 커밋 안 한 파일 수. 커밋 목록(시작점 이후, 최대 50개).
  - 바뀐 파일: 전용 워크트리면 시작점 대비(커밋한 것 + 커밋 안 한 것 + 새 파일), 원래 폴더면 마지막 커밋 대비. 파일마다 상태(M·A·D·R), 커밋 안 함 점, +/−, 펼치면 줄 번호 두 칸·추가/삭제 색·줄 단위 문법 강조(highlight.js)의 diff. 변경이 작으면(600줄 이하) 처음부터 펼치고, 파일당 400줄 넘으면 "더 보기". 전체 diff는 1.5MB, 새 파일은 40개·300KB까지.
  - 새로 읽기: 답변 중엔 4초마다, 답변이 끝날 때, 창으로 돌아올 때, 새로 고침 버튼.
  - 확인: 실습 저장소 워크트리 대화에서 커밋 1개 + 수정 2개 + 새 파일 1개가 정확히 보임, 분리된 HEAD 폴더는 "브랜치 없음", 너비 끌기.
- **떠 있는 입력창(2026-12-02)**: 대화 화면의 입력창을 대화 위에 띄운다(`position: absolute` 아래쪽). 그 뒤 영역(입력창 위 48px부터 바닥까지)은 `backdrop-filter: blur(16px)` + 아래로 갈수록 진해지는 색, 위쪽 경계는 `mask-image`로 서서히 흐려지게 해 대화가 입력창 뒤로 스며들듯 사라진다. 입력창 높이(글이 길어지면 커짐)를 ResizeObserver로 재서 대화 아래 여백(`--composer-h`)을 맞춰, 맨 아래로 내렸을 때 마지막 글이 가려지지 않는다.
  - 함께 고친 버그: 화면 등장 애니메이션(`fadeThrough`)이 `both`로 끝난 상태를 계속 붙잡고 있으면 Chrome·Safari가 그 안쪽의 `backdrop-filter`를 그리지 않는다(애니메이션 중인 요소가 흐림의 기준 영역이 됨). `.chat`·`.newchat`·`.flow-card`·`.newchat-box`·`.usage-head`를 `backwards`로 바꿔 끝나면 놓아 준다.
- **답변 중 보내기(2026-12-02)**: 답변 중에도 입력창이 열려 있다. Enter = 지금 보내기, ⌘Enter = 끝나면 보내기(Claude 데스크톱과 같은 키).
  - Claude: 지시문을 `-p` 인자 대신 표준 입력(`--input-format stream-json`)으로 보내고 입력을 열어 둔다. 답변 중에 온 말은 같은 입력으로 써 넣으면 Claude가 도구를 다 쓰고 다음 단계로 넘어갈 때 읽어 그 답변에 반영한다(실험: `sleep 8` 도중 보낸 "끝에 BANANA라고 말해"가 같은 턴 답에 반영). `--replay-user-messages`로 Claude가 읽어 간 말을 세어, 다 읽었으면 결과(`result`)가 올 때 입력을 닫아 프로세스를 끝낸다. 아직 안 읽은 말이 있으면 그 결과는 중간 결과로 보고 기다린다. 화면에서는 지금까지의 답변을 끊고 "사용자 말(답변 중 보냄) → 이어지는 답변" 순서로 보여 준다(아직 아무 글도 없던 답변 자리는 사용자 말로 바꿔 빈 답변을 남기지 않는다). `/스킬`도 이 방식에서 그대로 동작(확인).
  - 끼워 넣을 수 없을 때(Codex, 또는 에이전트를 바꿔 보냈을 때): 대기열 맨 앞에 "곧 보냄"으로 넣고 지금 답변을 멈춘 뒤 바로 이어서 보낸다. Codex 앱으로 보낸 턴은 앱이 처리 중이라 멈출 수 없어 끝난 뒤 보낸다.
  - 대기열(`chat.queue`, 대화 목록에 함께 실려 화면에 보임): 입력창 위에 "끝나면 보냄" 줄로 보이고, 줄마다 "지금 보내기"·✕. 답변이 정상으로 끝나면 하나씩 보낸다. 멈췄거나 오류면 보내지 않고 남겨 둔다. 보내는 즉시 입력칸을 비워, 응답을 기다리는 사이 새로 쓴 글이 지워지지 않게 했다(실패하면 되돌림).
  - 확인: 답변 중 Enter로 보낸 "숫자는 한글로 써 줘"가 같은 답에 반영("커밋은 한 개입니다"), ⌘Enter로 넣은 말이 답변이 끝난 뒤 자동으로 보내짐. Codex 쪽(멈추고 이어 보내기)은 화면에서 직접 확인하지 않음.
- **사이드 채팅(2026-12-02)**: 대화 머리의 "사이드 채팅" 버튼(오른쪽 패널의 탭, "작업 상태"와 나란히). 본 대화를 갈라(Claude `--fork-session`, Codex `exec fork`) 따로 묻는 숨은 대화(`side: true`, 목록·알림·부모 카드에 나오지 않음)를 만든다. 본 대화 맥락은 알지만 여기서 나눈 말은 본 대화에 남지 않고, 읽기 전용으로 답한다. 본 대화가 답변 중이어도 물을 수 있다. "새로 시작"은 사이드 채팅을 지우고 다음 질문에서 지금 시점으로 다시 갈라 시작. 에이전트를 바꾸면 그 에이전트로 새로 시작. 그 에이전트 세션이 아직 없으면 본 대화의 최근 요청·마지막 답변을 붙여 보낸다. 본 대화를 지우면 함께 지운다. 확인: 본 대화가 답변 중일 때 "내가 맨 처음 한 말"을 물어 정확히 답함, 본 대화에는 남지 않음.
- **입력창 뒤 흐림 다듬기(2026-12-02)**: 흐림·어둡게 하기는 입력창 뒤로 가려진 글이 있을 때(위로 스크롤했을 때)만 서서히 나타난다(`.composer-wrap.covered`). 맨 아래에 있거나 대화가 짧으면 배경이 바닥까지 그대로 보인다. 색은 조금 옅게(0.32→0.55), 위쪽 경계는 96px에 걸쳐 풀어 경계선이 덜 보이게. 크리스마스 테마의 메시지 판(`.messages-inner` 배경)이 대화가 짧으면 마지막 글에서 끊기던 것을 바닥(입력창 뒤)까지 이어지게 했다(`.messages`를 세로 flex로, 판은 `flex: 1 0 auto`).
  - 다시 바꿈: 흐림이 너무 약하다는 의견(Claude 데스크톱 입력창과 비교)에 따라, 흐림을 항상 켜고 `blur(32px) saturate(150%)`로 키웠다. 덮는 색은 아주 옅게(0.12→0.28), 위쪽 경계는 84px에 걸쳐 풀었다. 스크롤할 때만 켜던 `.covered`는 없앴다. 크리스마스 테마의 메시지 판은 바닥까지 잇되 입력창 뒤(아래 여백)에서는 `mask-image`로 서서히 사라져 흐려진 배경 그림이 비치게 했다. 입력창 상자는 조금 더 불투명하게(0.86·크리스마스 0.88).
  - 가운데 맞추기: 메시지 영역은 스크롤 막대(10px)만큼 좁아져 판이 5px 왼쪽으로 치우쳤다. `scrollbar-gutter`는 앱(WKWebView)에서 듣지 않아, 스크롤 막대 너비(`offsetWidth - clientWidth`)를 재서 `--sbw`로 넘기고 입력창 오른쪽 여백에 더한다. 크리스마스 테마 판은 832px로 넓혀 입력창(800px)을 양옆 16px씩 감싸고, 안쪽 여백 40px로 글줄은 입력창과 맞춘다. 확인: Chrome에서 양옆 간격 16px·16px.
- **대기열 멈춤 안내·사이드 채팅 진행 중 맥락(2026-12-03)**:
  - 멈추거나 오류로 끝난 뒤에는 걸어 둔 말을 일부러 보내지 않는데, 화면에는 "대기 중"만 보여 왜 안 나가는지 알 수 없었다. 이제 대기열 위에 이유("답변을 멈춰서 걸어 둔 말을 보내지 않고 기다려요" 등)와 "이어서 보내기"(맨 앞 말부터 다시 차례로 보냄) 버튼을 보여 준다. 앱을 다시 켜도 대기열은 남아 같은 안내가 나온다(자동으로 보내지 않음).
  - 함께 고친 버그: 사용자가 멈춘 Claude 답변이 "오류(종료 코드 143)"로 기록됐다. Claude CLI는 멈춤 신호(SIGTERM)를 받으면 스스로 143(=128+15)으로 끝나서 `signal`이 비어 온다. 멈춘 프로세스를 `WeakSet`에 기억해 두고 '멈춤'으로 기록한다.
  - 사이드 채팅: 본 대화가 답변 중이면 갈라 온 세션에 그 답변이 다 담기지 않았을 수 있어, 지금까지의 답변(글과 도구 사용, 길면 끝 3000자)을 질문에 붙여 보낸다. 확인: 본 대화가 f6→f1 파일을 읽는 도중 "어디까지 했어?"에 "f6.ts와 f5.ts 두 개를 읽었어요"로 답함.
  - Codex 답변 중 Enter 확인: 지금 답변이 '멈춤'으로 끝나고 보낸 말이 바로 이어 나가며, Codex는 원래 하던 일을 기억한 채 새 지시(숫자를 한글로)를 반영해 끝까지 마침.
  - WebKit 확인: 앱(WKWebView)과 같은 엔진인 Safari에서 크리스마스 테마의 판·입력창이 가운데(양옆 약 16px)로 맞고, 흐림·안내 줄이 Chrome과 같게 보임.
- **다른 앱 세션을 대화 목록에 섞기(2026-12-03)**: 사이드바 아래에 "Claude Code에서 진행 중"·"Codex에서 진행 중"으로 따로 묶던 다른 앱(Claude 데스크톱·CLI, Codex 앱·CLI) 세션을, 그 에이전트의 대화 묶음 안에 함께 넣는다(Claude·Codex 탭에서도 같은 목록). 대화와 세션을 최근 활동 순으로 섞고(대화 `updatedAt`, 세션 `lastActivityAt`), 하위 대화·하위 세션은 부모 밑에 둔다. 세션 줄도 대화 줄과 같은 모양(왼쪽 색 막대·여백)이고, 아래 줄의 "Claude 앱"·"Codex CLI"와 상태(실행 중·완료)로 구분한다. 묶음 머리의 개수·"답변 중"에도 세션을 센다.
- **앱에서 열기(2026-12-03)**: 대화 머리의 "앱에서 열기 ↗"(세션이 둘 다 있으면 고르는 메뉴). Pulse에서 하던 대화를 Claude·Codex 앱에서 이어 간다. 실시간 양방향 연동은 하지 않는다 — 같은 세션 기록에 두 곳이 동시에 쓰면 메시지가 빠질 수 있다(공식 문서 sessions.md). 그래서 답변 중에는 막고, 앱에서 연 뒤 Pulse에서 다시 보내면 기존처럼 앱이 쥔 세션을 갈라(fork) 따로 이어 간다(확인함).
  - Claude: 공식 CLI `claude --desktop --resume <세션>`(desktop.md "Coming from the CLI?", CLI 2.1.334에 옵션 있음). 터미널이 아니면 "can't run non-interactively"로 거절해서 macOS `script -q /dev/null`로 가짜 터미널을 붙인다. 이때 표준 입력이 소켓·파이프면 `script`가 `tcgetattr`에서 실패하므로 `/dev/null`('ignore')로 준다. Claude 앱 구독 로그인에서만 된다(API 키 X). `claude://code/continue?session=…` 링크는 공식 문서에 없어 쓰지 않는다.
  - Codex: 앱 딥링크 `codex://threads/<스레드>`. CLI(`codex exec`)로 만든 스레드도 앱에 그대로 열린다(확인).
  - 다른 앱에서 가져온 대화는 기존 "원래 앱에서 열기"(메뉴바 앱이 그 세션 창으로 이동)를 그대로 쓴다.
- **대화 머리 정리(2026-12-03)**: 기능·문구가 한 줄에 다 늘어서 있던 머리를 나눴다.
  - 왼쪽: 1줄 제목, 2줄 작은 정보(폴더 · 브랜치 · 에이전트). 알약 모양 칩(브랜치·"Claude Code 마지막 답변")을 글자로 바꾸고, 마지막에 답한 에이전트만 색으로, "답변 중"일 때만 작은 표시. 세션 id·브랜치 전체는 툴팁.
  - 오른쪽: 오른쪽 패널 켜기(사이드 채팅·작업 상태)는 아이콘 두 개 묶음, 주요 동작인 "넘기기"만 글자 버튼, 나머지(앱에서 열기·하위 대화 만들기·대화 지우기)는 "⋯" 더 보기 메뉴로. 지우기는 메뉴 맨 아래에 구분선과 빨간 글씨로 떼어 둔다.
- **대화 이름 짓기(2026-12-03)**: 첫 메시지를 50자에서 자른 제목("파일 업로드 500개 한도가 걸려있을거야 120번 mr 보면 그 제한이 변경된 건지 …")이 길고 어색해서, 브랜치 이름처럼 Claude Haiku에 짧게 물어 사이드바용 제목("MR 120 업로드 한도 변경 확인")을 짓는다(`src/chat/naming.ts`의 `suggestTitle`).
  - 새 대화·하위 대화를 만들면 먼저 잘린 첫 메시지로 보여 주고, 몇 초 뒤 지은 제목으로 바꾼다. 그 사이 사용자가 이름을 바꿨으면 덮어쓰지 않는다. 20자 이하 한 줄이면 그대로도 읽기 좋아서 모델을 부르지 않는다. 사이드 채팅("사이드 · …")과 다른 앱에서 가져온 대화(앱이 지은 이름)는 그대로 둔다.
  - 규칙: 메시지와 같은 언어, 한국어는 20자 안팎 명사구("…확인·수정·정리·질문"), MR 번호·파일·화면 이름처럼 구체적인 것은 남기고 인사·부탁 말투는 뺀다.
  - 메시지를 그대로 보내면 Haiku가 가끔 제목 대신 질문에 답해 JSON이 오지 않았다(5개 중 3개 실패). `<message>`로 감싸 "답하지 말고 제목만"이라고 보내고, 실패하면 한 번 더 묻는다 → 10개 모두 성공.
  - 이미 있는 대화는 "⋯" 메뉴의 "이름 새로 짓기"(처음 요청 몇 개와 마지막 요청을 보고 짓기)와 "이름 직접 바꾸기"(제목 두 번 누르기와 같음)로 바꾼다. 하위 대화 이름이 바뀌면 부모 대화의 하위 대화 카드 제목도 맞춘다.
- **잠깐 나타났다 사라지는 세션 숨기기(2026-12-03)**: 사이드바에 "T-01"·"<사용자 이름>-98" 같은 세션이 몇 초씩 나타났다 사라졌다. Claude Code는 `claude -p`(한 번짜리 실행)도 `~/.claude/sessions/<pid>.json`에 실행 중 세션으로 등록하고, 이름이 없으면 폴더 이름 + 번호로 지어 준다(`nameSource: "derived"`). Pulse의 제목·브랜치 이름 짓기(임시 폴더 `…/T`에서 실행 → "T-01")와 사용량 확인(홈 폴더 → "<사용자 이름>-98")이 그것이었다. 둘 다 `--no-session-persistence`로 실행하므로, 이 옵션이 명령줄에 있는 프로세스는 세션 목록에서 뺀다(`ps -o args=`, 프로세스마다 한 번 확인, pid+시작 시각으로 기억). 같은 날 사용량 확인에 이 옵션을 붙여 홈 폴더에 `/usage`만 든 빈 세션 기록이 3분마다 쌓이던 것(213개)도 막았다.
