# 운영

## 이미지

공개 이미지는 `ghcr.io/pure-night/pocketrisu-server-mode`(amd64, arm64)입니다. `v` 태그를 올리면 GitHub Actions가 만들어 `latest`, `v<버전>`, `v<기본 버전>` 태그로 올립니다. 직접 빌드할 때:

```bash
docker build -t ghcr.io/pure-night/pocketrisu-server-mode:latest .
```

이미지에는 서버, 빌드된 웹 앱, 코어용 Chromium, tini가 들어갑니다. Chromium 때문에 원래 이미지보다 큽니다.

## 실행 (docker compose)

```yaml
services:
  risuai:
    image: ghcr.io/pure-night/pocketrisu-server-mode:latest
    restart: always
    ports:
      - 6001:6001
    volumes:
      - risuai-save:/app/save
```

- 서버가 시작되면 코어 Chromium이 자동으로 뜹니다. 따로 띄울 것은 없습니다.
- 첫 설치: 비밀번호가 없거나 DB가 없으면 코어는 기다립니다(코어는 DB를 만들지 않음). 브라우저에서 비밀번호를 정하고 앱을 한 번 열면, 최대 90초 안에 코어가 붙습니다.
- 기존 PocketRisu 데이터 볼륨을 그대로 연결하면 됩니다. 저장 형식은 같습니다.

## 원격 접속

서버 모드는 생성 상태·채팅 갱신·DB 변경·권한 요청을 SSE(`/api/core/events`)로 받습니다. 그래서 SSE를 그대로 통과시키는 경로로 접속해야 합니다.

- **리버스 프록시(nginx 계열):** 서버가 `X-Accel-Buffering: no`와 `Cache-Control: no-transform`을 보내므로 기본 설정으로 통과합니다. 응답 버퍼링을 강제로 켜 둔 설정이라면 이 경로만 끄세요.
- **Tailscale:** PC에서 `tailscale serve --bg http://localhost:6001`. Go 리버스 프록시는 `text/event-stream`을 즉시 전달합니다.
- **Cloudflare Quick Tunnel은 쓰지 마세요.** Cloudflare 문서상 Quick Tunnel은 SSE를 지원하지 않습니다. 이 경우 클라이언트는 30초마다 하는 상태 확인으로만 작업 종료를 알게 되고, 권한 확인 창과 실시간 반영이 동작하지 않습니다. 계정으로 만든 이름 있는 터널은 문제없습니다.

## 환경변수

| 이름 | 기본값 | 설명 |
|---|---|---|
| `RISU_CORE_CHROMIUM` | `/usr/bin/chromium`(이미지) | 코어용 Chromium 경로 |
| `RISU_CORE_LAUNCH` | 켜짐 | `off`면 서버가 코어를 띄우지 않음(디버깅용) |

## 상태 확인

- `GET /api/core/status`(로그인 필요): 코어 연결 여부, 진행·대기 중인 작업, 실행기 상태(`launcher`)
- 컨테이너 로그
  - `[CoreLauncher] Core launched` — 코어 Chromium 실행
  - `[CoreHost] Core WebSocket connected and authenticated` — 코어 접속 완료
  - `[Server] Received SIGTERM, flushing pending data...` — 정상 정지

## 서버 모드가 추가하는 파일

`save/` 안에 `__core_key`(코어 인증 키, 서버가 자동 생성)만 추가합니다. 나머지 저장 구조는 원래 PocketRisu와 같습니다.

## 버전

- 표기는 `PocketRisu 기본 버전.서버 모드 번호`입니다(예: `1.19.0.1`). 기본 버전은 `package.json`의 `version`(원본 그대로), 서버 모드 번호는 `serverMode.build`입니다.
- 서버 모드를 고쳐 내보낼 때 `serverMode.build`를 1 올립니다. 원본 PocketRisu 새 버전을 합치면 `version`을 원본에 맞추고 번호는 1부터 다시 셉니다.
- 홈 화면: 왼쪽은 PocketRisu 버전만 보여 줍니다(원본의 업데이트 알림·팝업·방문자 수는 표시하지 않음). 오른쪽은 서버 모드 버전이고, `serverMode.repo`·`serverMode.branch`에 적은 저장소 브랜치의 `package.json`이 더 새 버전이면 "새 버전"을 보여 줍니다(1시간마다 확인, `RISU_UPDATE_CHECK=false`면 확인하지 않음).

## 업데이트·재시작 시 주의

- 서버를 재시작하면 진행 중이던 생성은 사라집니다. 재시작 전에 `GET /api/core/status`로 작업이 없는지 확인하세요.
- 재시작은 수십 초 걸리고, 코어는 서버가 뜬 뒤 몇 초 안에 다시 붙습니다.

## 되돌리기

1. 바꾸기 전에 데이터 볼륨 전체를 백업합니다(예: `docker run --rm -v <볼륨>:/data -v <백업폴더>:/backup alpine tar cf /backup/save.tar -C /data .`).
2. compose의 `image`를 원래 PocketRisu 이미지로 되돌리고 `docker compose up -d`를 실행합니다.
3. 저장 형식이 같아서 데이터는 그대로 열립니다. `__core_key`는 남아 있어도 무해합니다.
