# PocketRisu 서버 모드

PocketRisu를 서버에서 처리하도록 바꾼 버전입니다. 클라이언트에서 보내고 닫아도, 서버가 생성·플러그인·후처리·저장을 끝까지 합니다.
기준 버전은 PocketRisu v1.19.0(`9991befc`), 작업 브랜치는 `server-mode`입니다.

## 왜 만들었나

원래 PocketRisu는 서버가 있어도 **실제 처리는 브라우저가 합니다**. 프롬프트 조립, 모델 요청, 플러그인, 트리거, 에셋메이드 같은 후처리가 모두 브라우저 안에서 돕니다. 서버는 저장소일 뿐입니다.
그래서 모바일 브라우저가 백그라운드로 가거나 화면이 꺼지면 생성이 멈추거나 끊깁니다.

서버 모드는 이 처리를 **서버 안의 "코어"** 로 옮깁니다. 클라이언트는 원래 UI를 그대로 쓰되 명령만 보내고 결과를 받아 보여 줍니다(server-authoritative / thin client).

## 결과

- 클라이언트에서 보내고 바로 닫아도 서버가 끝까지 생성·후처리·저장합니다. 다시 열면 결과가 이미 있습니다.
- 플러그인(모델 공급자, 에셋메이드 일러스트 등)도 서버 코어에서 돕니다. 권한 확인 창은 클라이언트로 중계합니다.
- 재생성·이어쓰기·정지·여러 채팅 대기열이 서버 기준으로 동작합니다.
- 기존 저장 형식은 바꾸지 않았습니다. 원래 PocketRisu로 되돌려도 데이터가 그대로 열립니다.
- 실사용 데이터(약 21GB, 캐릭터 31개, 플러그인 12개)로 운영 중입니다.

## 구조 한눈에

```
 클라이언트 브라우저 (원래 Risu UI, 화면은 각자 그림)
   │ 보내기·정지·재생성 명령 (HTTP)        ▲ 생성 상태·채팅 갱신·DB 변경 (SSE)
   │ 설정 편집 → JSON 패치 저장            │
   ▼                                       │
 ┌──────────────── Docker 컨테이너 ─────────────────────┐
 │ server.cjs (기존 저장 서버, SQLite)                   │
 │   + core-host.cjs   코어 중계: 명령·이벤트·권한       │
 │   + core-launcher   코어 Chromium 실행·감시·재시작    │
 │        │ WebSocket                                    │
 │        ▼                                              │
 │ 코어: 화면 없는 Chromium에서 core.html                │
 │   PocketRisu 로직 그대로(sendChat, 플러그인, 트리거)  │
 └───────────────────────────────────────────────────────┘
```

자세한 내용은 [architecture.md](architecture.md)에 있습니다.

## 문서

| 문서 | 내용 |
|---|---|
| [architecture.md](architecture.md) | 구성 요소, 데이터 흐름, 동기화 방식, 바뀐 파일 |
| [decisions.md](decisions.md) | 설계 결정과 근거, 넣었다가 뺀 것 |
| [bugs-found.md](bugs-found.md) | 만들면서 찾은 버그와 원인·수정 |
| [testing.md](testing.md) | 시험 방법, 시험 목록과 결과 |
| [operations.md](operations.md) | 배포, 환경변수, 로그, 되돌리기 |
| [development-log.md](development-log.md) | 단계별 진행 기록 |
| [ai-workflow.md](ai-workflow.md) | AI 도구를 써서 개발한 방식 |

## 규모

- 새 코드 약 13,000줄(테스트 제외): 코어 진입점·실행기(`src/core.ts`, `src/ts/core/`), 서버 중계·실행기(`server/node/core-*.cjs`), 배치·자동 제안·`.po` 처리 등
- 기존 파일 56개 수정(테스트 제외), 약 4,700줄 추가·940줄 삭제(동기화·저장·플러그인 저장소·재생성·번역 경로 등)
- 테스트 약 5,700줄 추가. 클라이언트 1,987개, 서버 266개 통과

## 지원 범위

코어를 띄울 수 있는 환경(Docker, Chromium·Chrome·Edge가 있는 Windows·macOS·Linux)만 지원합니다. 코어가 없으면 브라우저에서 대신 생성하지 않고 보내기를 막습니다. 이유는 [decisions.md](decisions.md#서버-기준으로만)에 있습니다.

| 환경 | 상태 |
|---|---|
| Docker (Linux 컨테이너, `ghcr.io/pure-night/pocketrisu-server-mode`) | 지원, 실사용 중 |
| Windows·macOS·Linux에서 직접 실행 | 지원(Chromium·Chrome·Edge 자동 탐색, 다른 경로는 `RISU_CORE_CHROMIUM`으로 지정). Windows(Edge)에서 테스트함. macOS·Linux는 Docker 밖에서 아직 테스트하지 않음 |
| 포터블 패키지 | 지원. 원본과 같은 GitHub Actions로 만들고, 업데이트(`update.bat`/`update.sh`)는 이 저장소의 릴리스를 받음. 태그는 `v<기본 버전>.<서버 모드 번호>`(예: `v1.19.0.1`)이고 `package.json`과 다르면 빌드가 멈춤 |
| 안드로이드 Termux | **미지원.** 검증하지 않았습니다. Termux 저장소에 Chromium은 있지만, 안드로이드가 백그라운드 프로세스를 종료할 수 있고 스마트폰 메모리를 약 1GB 더 씁니다. 서버가 그 스마트폰 자체라면 "클라이언트를 닫아도 처리"라는 목표에도 맞지 않습니다 |

### 원격 접속

| 방법 | 상태 |
|---|---|
| 리버스 프록시(nginx, Nginx Proxy Manager 등) | 권장. SSE가 통과하도록 서버가 `X-Accel-Buffering: no`를 보냄 |
| Tailscale (`tailscale serve --bg http://localhost:6001`) | 권장. 포트포워딩 없이 접속 가능, SSE 즉시 전달 |
| Cloudflare 이름 있는 터널(계정 필요) | 사용 가능 |
| Cloudflare Quick Tunnel (앱의 "원격 접속 열기") | **비권장.** Quick Tunnel은 SSE를 지원하지 않습니다. 보내기·저장은 되지만 답변이 최대 30초 늦게 보이고, 플러그인 권한 확인 창이 뜨지 않으며, 코어가 바꾼 내용이 실시간으로 반영되지 않습니다 |
