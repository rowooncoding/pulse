# Pulse

Claude Code와 Codex를 한곳에서 보고, 대화하고, 서로 일을 넘기는 macOS 메뉴바 앱이에요.

- **상황판**: 지금 어느 저장소에서 어떤 에이전트가 뭘 하는지, 끝났는지 메뉴바와 알림으로 알려 줘요. 하위 세션(Claude 데스크톱)은 부모 밑에 묶어 보여 줘요.
- **채팅**: Claude Code·Codex를 골라 대화해요. 모델·권한(읽기 전용·수정 허용·전체 허용)을 고르고, `/`로 스킬을 불러요. 다른 앱에서 시작한 세션도 이어받을 수 있어요.
- **넘기기**: 한 대화 안에서 다른 에이전트에게 "리뷰 요청"이나 "이어서 작업"으로 넘겨요.
- **하위 대화·워크트리**: 대화에서 갈라진 하위 대화를 만들어 일을 나누고, 대화마다 전용 git 워크트리(브랜치 이름은 첫 메시지를 보고 `feature/…`·`fix/…`)에서 작업할 수 있어요.
- **분할창**: 사이드바에서 ⌘-클릭(또는 "옆에 열기")으로 두 대화를 나란히 띄워 각각 보내요.
- **작업 상태 패널**: 대화 오른쪽에서 지금 브랜치·원격과의 차이·커밋과 바뀐 코드(diff)를 봐요.
- **앱에서 열기**: Pulse에서 하던 Claude·Codex 대화를 Claude 앱·Codex 앱에서 이어 가요.
- **사진·파일 보내기**: 입력창에 사진이나 PDF·문서·CSV 같은 파일을 붙여넣거나(⌘V) 끌어다 놓아 Claude·Codex에게 함께 보내요.
- **폴더 연결·아무 폴더에서 작업**: Pulse 앱 창에서 폴더를 끌어다 놓거나 클립 버튼으로 고르면 복사하지 않고 원래 폴더를 연결해요. 새 채팅의 "다른 폴더 고르기…"로 git 저장소가 아닌 폴더도 작업 공간으로 쓸 수 있어요.
- **답변 중 보내기·사이드 채팅**: 답변 중에도 Enter로 바로 끼워 넣거나 ⌘Enter로 끝난 뒤 보내요. 사이드 채팅으로 본 대화는 그대로 두고 따로 물어볼 수 있어요.
- **자동 교차 리뷰**: Claude가 구현 → Codex가 리뷰 → Claude가 반영(최대 2번) → 승인 대기.
- **사용량**: 두 계정(구독)의 5시간·주간 사용 한도를 한 화면에서 봐요.

> 비공식 개인 프로젝트예요. Anthropic·OpenAI와 관계없어요. Claude Code·Codex가 로컬에 남기는 기록과 CLI를 읽고 실행해서 동작하고, 그 형식이 바뀌면 일부 기능이 멈출 수 있어요.

## 필요한 것

- macOS 14 이상, Xcode 명령줄 도구(`xcode-select --install`)
- Node.js 22, pnpm
- 로그인된 [Claude Code](https://docs.claude.com/claude-code) CLI(`claude auth login`)와 Codex CLI(`codex login`)
- (선택) 알림을 보려면 시스템 설정 → 알림에서 Pulse 허용

## 설치

```bash
pnpm install
pnpm build:menubar
```

`~/Applications/Pulse.app`이 만들어지고 실행돼요. Spotlight에서 "Pulse"로 열 수 있고, 메뉴바 메뉴에서 "로그인 시 자동 실행"을 켤 수 있어요.

터미널에서도 쓸 수 있어요.

```bash
node dist/cli.js            # 터미널 상황판
node dist/cli.js flow review "할 일" --repo <저장소>   # 자동 교차 리뷰
```

## 구조

| 위치 | 하는 일 |
|---|---|
| `src/adapters/` | Claude Code·Codex 세션 기록 읽기 |
| `src/chat/` | 채팅 엔진(헤드리스 실행·넘기기·하위 대화·스킬·모델) |
| `src/flow/` | 자동 교차 리뷰 흐름 |
| `src/server.ts` | 앱이 띄우는 로컬 서버(127.0.0.1, 매번 새 토큰 필요) |
| `web/` | 채팅 화면(React + Vite) |
| `menubar/` | macOS 메뉴바 앱(Swift, WKWebView) |

자세한 설계와 결정 이유는 [DESIGN.md](DESIGN.md)에 있어요.

## 주의

- 채팅의 "수정 허용"·"전체 허용"과 Chrome 제어는 에이전트가 **확인 없이** 파일을 고치거나 명령·브라우저 조작을 할 수 있게 해요. 믿을 수 있는 작업에만 쓰세요.
- 사용량·세션 정보는 로컬 기록에서 읽어요. 데이터는 `~/.ai-status/`에만 저장되고 밖으로 보내지 않아요.

## 사용한 외부 자료

- 크리스마스 테마의 배경 그림(`web/src/themes/xmas-scene.svg`)은 [ASAP-Lab claude-code-themes](https://github.com/aiasapkr/ASAP-Lab)의 xmas 장면이에요. MIT 라이선스, Copyright (c) 2026 ASAP (@ai.asap.kr) — 전문은 `web/src/themes/ASAP-LICENSE.txt`.
