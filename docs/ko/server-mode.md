<p align="center">
  <a href="../en/server-mode.md">English</a> | <strong>한국어</strong>
</p>

# 서버 모드 가이드

서버 모드에서는 프롬프트 조립, 모델 요청, 플러그인, 트리거, 후처리를 모두 서버에서 처리합니다.

- [동작 방식](#동작-방식)
- [처음 실행](#처음-실행)
- [원격 접속](#원격-접속)
- [원본 PocketRisu와 다른 점](#원본-pocketrisu와-다른-점)
- [설정](#설정)
- [원본 PocketRisu로 돌아가기](#원본-pocketrisu로-돌아가기)


## 동작 방식

서버는 화면 없는 Chromium에서 PocketRisu 코드를 실행하며, 이를 **코어**라고 부릅니다. 클라이언트는 서버에 명령을 보내고 처리 결과를 받아 표시합니다.

```
 클라이언트 브라우저 (원래 PocketRisu UI)
   │ 명령 (HTTP)                ▲ 진행 상태, 채팅 갱신, 데이터 변경 (SSE)
   ▼                            │
 PocketRisu 서버 ── WebSocket ── 코어 (화면 없는 Chromium)
   데이터 저장                       프롬프트, 모델 요청,
                                     플러그인, 트리거, 후처리
```


## 처음 실행

1. 서버를 실행합니다. 코어는 서버가 자동으로 띄웁니다.
2. `http://localhost:6001`에 접속해 비밀번호를 설정합니다.
3. 약 90초 이내에 코어가 연결됩니다.

Chromium, Chrome, Edge가 없으면 Google의 Chrome Headless Shell을 설치 폴더의 `browser/`에 자동으로 받습니다. 화면 없는 Linux 서버에서 이 브라우저가 실행되지 않으면 `sudo apt install chromium`으로 설치합니다. 다른 위치에 설치한 브라우저를 쓰려면 `RISU_CORE_CHROMIUM`에 경로를 지정합니다.


## 원격 접속

Tailscale, 리버스 프록시 또는 Cloudflare의 이름 있는 터널로 접속합니다. Quick Tunnel은 SSE를 지원하지 않아 비활성화되었습니다. [원격 접속 가이드](remote.md)를 참고하세요.


## 원본 PocketRisu와 다른 점

- 코어가 연결되지 않으면 보내기가 차단되며, 브라우저에서 대신 생성하지 않습니다.
- 생성은 한 번에 하나씩 진행되며, 다른 채팅은 대기열에서 기다립니다.
- Termux(안드로이드)는 지원하지 않습니다.


## 설정

| 환경변수 | 기본값 | 설명 |
| --- | --- | --- |
| `RISU_CORE_CHROMIUM` | 자동 탐색 (Docker는 `/usr/bin/chromium`) | 코어가 사용할 Chromium, Chrome, Edge 경로 |
| `RISU_CORE_LAUNCH` | 켜짐 | `off`로 설정 시 서버가 코어를 띄우지 않음 |
| `RISU_UPDATE_CHECK` | 켜짐 | `false`로 설정 시 홈 화면의 업데이트 확인을 끔 |

코어 상태는 `GET /api/core/status`(로그인 필요)로 확인할 수 있습니다.


## 원본 PocketRisu로 돌아가기

데이터를 백업한 뒤, 사용하던 `save` 폴더나 볼륨으로 원본 PocketRisu를 실행하면 됩니다.


---

← [README로 돌아가기](../../i18n/README.ko.md)
