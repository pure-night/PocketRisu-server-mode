# Contributing to PocketRisu Server Mode

[한국어](#한국어)

This repository is a fork of [PocketRisu](https://github.com/PocketRisu/PocketRisu) reworked into server mode. It follows PocketRisu releases and keeps its own changes small.

## Reporting issues

Open an issue in this repository. Include the version shown on the home screen (for example `1.19.0.1`), how you run it (Docker, direct), how you connect (reverse proxy, Tailscale, …), the client device and browser, and any server log or browser console lines around the problem.

## Pull requests

- Open pull requests against the `server-mode` branch.
- For larger changes, open an issue first so we can agree on the direction.
- Run `pnpm run check` and `pnpm test` before opening the pull request.

## What we look for

- **Server-centered**: Screen actions such as typing and scrolling stay on the client; generation, post-processing, and saving run on the server.
- **Compatibility**: Plugins and modules must work without modification. No exceptions for specific plugins.
- **The server's advantage**: Once the server accepts a message, processing must run to the end regardless of client connections.

---

## 한국어

이 저장소는 [PocketRisu](https://github.com/PocketRisu/PocketRisu)를 서버 모드로 바꾼 fork입니다. 원본 릴리스를 따라가며 자체 변경 사항은 최소한으로 유지합니다.

### 이슈 제보

이슈는 이 저장소에 등록해 주세요. 제보할 때는 홈 화면의 버전(예: `1.19.0.1`), 실행 방식(Docker, 직접 실행), 접속 방식(리버스 프록시, Tailscale 등), 클라이언트 기기와 브라우저, 문제 발생 전후의 서버 로그나 브라우저 콘솔 로그를 함께 남겨 주세요.

### PR

- PR은 `server-mode` 브랜치로 보냅니다.
- 규모가 큰 변경은 먼저 이슈를 통해 방향을 조율합니다.
- PR을 올리기 전에 `pnpm run check`와 `pnpm test`를 실행합니다.

### 기준

- **서버 중심**: 입력이나 스크롤 같은 화면 조작은 클라이언트에서 처리하며, 생성, 후처리, 저장은 서버에서 담당합니다.
- **호환성**: 플러그인과 모듈을 수정 없이 그대로 사용할 수 있어야 합니다. 특정 플러그인만을 위한 예외 처리는 추가하지 않습니다.
- **서버의 장점**: 서버가 요청을 받은 뒤의 처리는 클라이언트 연결 상태와 상관없이 끝까지 진행되어야 합니다.
