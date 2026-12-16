<p align="center">
  <img src="assets/pocketrisu-banner-1024.png" alt="PocketRisu — Self-hosted AI Roleplay Chat Platform" width="900" />
</p>

<h1 align="center">PocketRisu Server Mode</h1>

<p align="center">
  <strong>English</strong> | <a href="#한국어">한국어</a>
</p>

<p align="center">
  <a href="https://github.com/PocketRisu/PocketRisu">
    <img alt="Based on PocketRisu" src="https://img.shields.io/badge/based%20on-PocketRisu%20v1.19.0-blue" />
  </a>
  <a href="LICENSE">
    <img alt="License: GPL-3.0" src="https://img.shields.io/badge/license-GPL--3.0-green" />
  </a>
</p>

A fork of [PocketRisu](https://github.com/PocketRisu/PocketRisu) reworked into a **server mode**: send a message from a client and close it — the server finishes generation, plugins, post-processing, and saving on its own.

## Why

This started as a way to make a Risu that does its processing on the server. The client only shows the screen; generation, plugins, post-processing, and saving are handled by the server from start to finish.

To get there, server mode runs PocketRisu's logic in a **"core"** on the server (a headless Chromium). Clients keep the original UI, send commands, and show the results.

## What you get

- Send and close the client. The server generates, post-processes, and saves; the result is there when you come back.
- Plugins (model providers, illustration add-ons, …) run in the server core. Permission prompts and plugin windows are relayed to the client.
- Reroll, continue, stop, and queued chats all follow the server's state.
- The save format is unchanged. Your existing data works as is, and you can go back to the original PocketRisu at any time.

## Install

The core runs in Chromium (or Chrome/Edge) on the server machine, so that machine needs one.

| Method | Status |
|---|---|
| Docker (`ghcr.io/pure-night/pocketrisu-server-mode`) | Supported and in daily use. amd64 and arm64 images include Chromium. |
| From source (git clone) | Supported on Windows, macOS, and Linux. Chromium, Chrome, or Edge is found automatically; set `RISU_CORE_CHROMIUM` for another path. Tested on Windows; macOS and Linux are not tested outside Docker yet. |
| Portable package ([Releases](https://github.com/pure-night/PocketRisu-server-mode/releases)) | Windows x64, macOS (Apple Silicon), Linux x64/ARM. Node.js is bundled. Windows uses the built-in Edge; on macOS and Linux, install Chrome, Edge, or Chromium. Tested on Windows; macOS and Linux are not tested yet. Update with `update.bat` / `update.sh`, which download this repository's releases. |
| Install script | Not available. It installs the original PocketRisu. |

### Docker

```bash
curl -L https://raw.githubusercontent.com/pure-night/PocketRisu-server-mode/server-mode/docker-compose.yml -o docker-compose.yml
docker compose up -d
```

Open `http://localhost:6001`. The compose file uses the same volume name as the original PocketRisu, so an existing PocketRisu Docker install keeps its data. To update: `docker compose pull && docker compose up -d`.

To build the image yourself instead, run `docker build -t ghcr.io/pure-night/pocketrisu-server-mode:latest .` in a clone of this repository, then `docker compose up -d`.

### From source

Requires Node.js 22.12 or later and pnpm.

```bash
git clone -b server-mode https://github.com/pure-night/PocketRisu-server-mode.git
cd PocketRisu-server-mode
pnpm install
pnpm build
node server/node/server.cjs
```

Open `http://localhost:6001`. Running `node` directly (rather than `pnpm runserver`) lets the server finish pending saves when it is stopped.

### Notes

- The core starts with the server; there is nothing else to launch.
- An existing PocketRisu `save` folder or volume can be used as is.
- For remote access, use a reverse proxy or Tailscale. Cloudflare Quick Tunnel does not pass the live updates (SSE) server mode needs.
- Details: [operations](docs/server-mode/operations.md).

## Versions

Versions read as `PocketRisu base.server mode build`, for example `1.19.0.1`. The base follows the original PocketRisu release this fork is built on; the build counts server mode releases and restarts at 1 when a new PocketRisu release is merged. The home screen shows the PocketRisu version on the left and the server mode version on the right, with a notice when this repository has a newer one.

## Documentation

Server mode documents are in Korean: [docs/server-mode](docs/server-mode/README.md) — architecture, design decisions, bugs found, testing, operations, and how it was built with AI tools.

For everything else (features, migration from RisuAI, plugins), see the [original PocketRisu README](https://github.com/PocketRisu/PocketRisu#readme).

## Issues

- Problems with server mode: [issues in this repository](https://github.com/pure-night/PocketRisu-server-mode/issues)
- Problems that also happen in the original PocketRisu: [PocketRisu issues](https://github.com/PocketRisu/PocketRisu/issues)

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Credits & license

Built on [PocketRisu](https://github.com/PocketRisu/PocketRisu), which is derived from [RisuAI](https://github.com/kwaroran/RisuAI). Licensed under [GPL-3.0](LICENSE), like both.

---

## 한국어

[PocketRisu](https://github.com/PocketRisu/PocketRisu)를 **서버 모드**로 바꾼 fork입니다. 클라이언트에서 요청을 보내고 닫아도 서버가 생성, 플러그인, 후처리, 저장을 끝까지 처리합니다.

### 만든 이유

서버에서 처리를 담당하는 Risu를 만들기 위해 시작했습니다. 클라이언트는 화면만 보여 주고, 생성, 플러그인, 후처리, 저장은 서버가 처음부터 끝까지 맡습니다.

이를 위해 서버 모드에서는 PocketRisu의 처리 로직을 서버 내부의 **"코어"**(화면 없는 Chromium)에서 실행합니다. 클라이언트는 원래 UI를 그대로 사용하면서 명령을 보내고 결과를 받아 보여 줍니다.

### 달라지는 점

- 클라이언트에서 요청을 보내고 닫아도 서버가 생성, 후처리, 저장을 마칩니다. 다시 열면 이미 결과가 반영되어 있습니다.
- 플러그인(모델 공급자, 일러스트 애드온 등)도 서버 코어에서 실행됩니다. 권한 확인 창과 플러그인 창은 클라이언트로 중계합니다.
- 재생성, 이어쓰기, 정지, 여러 채팅의 대기열이 서버 기준으로 동작합니다.
- 저장 형식은 원본과 동일합니다. 기존 데이터를 그대로 사용할 수 있으며, 언제든 원래 PocketRisu로 돌아갈 수 있습니다.

### 설치

코어는 서버 PC의 Chromium(또는 Chrome, Edge)에서 실행되므로, 서버 PC에 이 중 하나가 설치되어 있어야 합니다.

| 방법 | 상태 |
|---|---|
| Docker (`ghcr.io/pure-night/pocketrisu-server-mode`) | 지원, 실사용 중. amd64, arm64 이미지에 Chromium 포함 |
| 소스에서 직접 실행 (git clone) | Windows, macOS, Linux 지원. Chromium, Chrome, Edge를 자동으로 찾으며, 다른 경로는 `RISU_CORE_CHROMIUM`으로 지정. Windows에서 테스트함. macOS, Linux는 Docker 밖에서 아직 테스트하지 않음 |
| 포터블 패키지 ([Releases](https://github.com/pure-night/PocketRisu-server-mode/releases)) | Windows x64, macOS(Apple Silicon), Linux x64/ARM. Node.js 포함. Windows는 기본 설치된 Edge를 사용하고, macOS와 Linux는 Chrome, Edge, Chromium 중 하나를 설치해야 함. Windows에서 테스트함. macOS, Linux는 아직 테스트하지 않음. 업데이트는 `update.bat` / `update.sh`로 하며 이 저장소의 릴리스를 받음 |
| 설치 스크립트 | 없음. 원본 PocketRisu를 설치함 |

**Docker**

```bash
curl -L https://raw.githubusercontent.com/pure-night/PocketRisu-server-mode/server-mode/docker-compose.yml -o docker-compose.yml
docker compose up -d
```

`http://localhost:6001`로 접속합니다. compose 파일은 원본 PocketRisu와 같은 볼륨 이름을 사용하므로, 원본을 Docker로 쓰던 데이터가 그대로 이어집니다. 업데이트할 때는 `docker compose pull && docker compose up -d`를 실행합니다.

이미지를 직접 빌드하려면 이 저장소를 받은 폴더에서 `docker build -t ghcr.io/pure-night/pocketrisu-server-mode:latest .`를 실행한 뒤 `docker compose up -d`를 실행합니다.

**소스에서 직접 실행** (Node.js 22.12 이상, pnpm 필요)

```bash
git clone -b server-mode https://github.com/pure-night/PocketRisu-server-mode.git
cd PocketRisu-server-mode
pnpm install
pnpm build
node server/node/server.cjs
```

`pnpm runserver` 대신 `node`로 직접 실행해야 합니다. 그래야 서버를 종료할 때 남은 저장 작업까지 마칩니다.

- 코어는 서버와 함께 시작되므로 따로 실행할 것은 없습니다.
- 기존 PocketRisu의 `save` 폴더나 볼륨을 그대로 사용할 수 있습니다.
- 원격 접속에는 리버스 프록시나 Tailscale을 사용하시기 바랍니다. Cloudflare Quick Tunnel에서는 서버 모드에 필요한 실시간 반영(SSE)이 동작하지 않습니다.
- 자세한 내용은 [운영 문서](docs/server-mode/operations.md)에서 확인할 수 있습니다.

### 버전

`PocketRisu 기본 버전.서버 모드 번호` 형식입니다(예: `1.19.0.1`). 기본 버전은 이 fork의 기반이 된 원본 PocketRisu 릴리스이며, 뒤의 번호는 서버 모드 릴리스마다 1씩 올라가고 원본의 새 버전을 병합하면 다시 1부터 시작합니다. 홈 화면 왼쪽에는 PocketRisu 버전이, 오른쪽에는 서버 모드 버전이 표시되며, 이 저장소에 새 버전이 있으면 알려 줍니다.

### 문서

[docs/server-mode](docs/server-mode/README.md)에 구조, 설계 결정, 발견한 버그, 테스트, 운영, AI 도구를 활용한 개발 방식이 정리되어 있습니다. 그 밖의 기능이나 RisuAI 이전, 플러그인 관련 내용은 [원본 PocketRisu README](https://github.com/PocketRisu/PocketRisu#readme)를 참고하시기 바랍니다.

### 이슈

- 서버 모드 문제: [이 저장소 이슈](https://github.com/pure-night/PocketRisu-server-mode/issues)
- 원본 PocketRisu에서도 발생하는 문제: [PocketRisu 이슈](https://github.com/PocketRisu/PocketRisu/issues)

### 크레딧과 라이선스

[RisuAI](https://github.com/kwaroran/RisuAI)에서 파생된 [PocketRisu](https://github.com/PocketRisu/PocketRisu)를 바탕으로 합니다. 라이선스는 두 프로젝트와 동일한 [GPL-3.0](LICENSE)입니다.
