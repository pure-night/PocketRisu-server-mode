<p align="center">
  <a href="../en/install.md">English</a> | <strong>한국어</strong>
</p>

# 설치 가이드

PocketRisu 서버 모드는 다음 세 가지 방법으로 설치할 수 있습니다.

- [1. 포터블 패키지](#1-포터블-패키지) — 미리 컴파일된 바이너리. Node.js 불필요.
- [2. Docker](#2-docker) — 컨테이너 환경. Chromium 포함.
- [3. Git Clone](#3-git-clone) — 소스 직접 빌드. 개발자/고급 사용자용.


## 시스템 요구사항

| 항목        | 최소         | 권장                  |
| ----------- | ------------ | --------------------- |
| **CPU**     | 1코어        | 2코어 이상            |
| **RAM**     | 2GB (실행만) | 4GB 이상 (빌드 포함)  |
| **디스크**  | 2GB          | 4GB 이상              |
| **브라우저** | 서버 PC의 Chromium, Chrome, Edge 중 하나 | 없으면 첫 실행 때 자동으로 받음 (100~125MB, Docker에는 포함) |
| **Node.js** | 22.12 이상   | (포터블/Docker는 불필요) |


---

## 1. 포터블 패키지

미리 컴파일된 바이너리를 다운로드해 실행합니다. Windows, macOS(Apple Silicon), Linux(x64/ARM)를 지원합니다.

### 다운로드

[Releases 페이지](https://github.com/pure-night/PocketRisu-server-mode/releases)에서 OS에 맞는 파일을 다운로드합니다.

| OS                      | 파일명                                                  |
| ----------------------- | ------------------------------------------------------- |
| Windows (x64)           | `PocketRisu-server-mode-vX.X.X.X-win-x64.zip`           |
| macOS (Apple Silicon)   | `PocketRisu-server-mode-vX.X.X.X-macos-arm64.tar.gz`    |
| Linux (x64)             | `PocketRisu-server-mode-vX.X.X.X-linux-x64.tar.gz`      |
| Linux (ARM)             | `PocketRisu-server-mode-vX.X.X.X-linux-arm64.tar.gz`    |

### 실행

**Windows**

zip 파일의 압축을 풀고 폴더 안의 `PocketRisu.exe`를 더블클릭합니다. 브라우저가 자동으로 열리면서 `http://localhost:6001`로 접속됩니다.

**macOS**

```bash
tar -xzf PocketRisu-server-mode-vX.X.X.X-macos-arm64.tar.gz
xattr -cr PocketRisu-server-mode-vX.X.X.X-macos-arm64
open PocketRisu-server-mode-vX.X.X.X-macos-arm64/PocketRisu.app
```

`xattr` 명령은 "Apple에서 확인할 수 없습니다" 경고를 우회하기 위한 일회성 작업입니다.

**Linux**

```bash
tar -xzf PocketRisu-server-mode-vX.X.X.X-linux-*.tar.gz
cd PocketRisu-server-mode-vX.X.X.X-linux-*
./start.sh
```

브라우저에서 `http://localhost:6001`로 접속합니다.

### 업데이트

홈 화면의 업데이트 팝업에서 "지금 업데이트"를 누르거나, 설치 폴더에서 아래 스크립트를 실행하면 이 저장소의 최신 릴리스를 내려받습니다.

- **Windows**: `update.bat` 더블클릭
- **macOS / Linux**: `./update.sh`

`save/` 폴더의 데이터는 그대로 보존됩니다.


---

## 2. Docker

Docker 또는 Docker Desktop이 설치된 환경에서 동작합니다.

> SidePocket을 Docker로 함께 쓰려면 Docker 29 이상이 필요합니다. 예전 버전에서 업데이트한 Docker는 29 이상이어도 이전 이미지 저장 방식을 그대로 쓸 수 있고, 그러면 SidePocket을 설치할 수 없습니다. `docker info --format '{{.DriverStatus}}'` 결과에 `containerd`가 보이면 됩니다.
>
> SidePocket 설치 스크립트는 원본 PocketRisu 이름이 붙은 이미지만 받습니다. 아래 실행과 업데이트 명령의 `docker tag`가 그 이름을 붙여 줍니다.

### Docker 설치

- **Windows / macOS**: [Docker Desktop](https://www.docker.com/products/docker-desktop/) 다운로드 후 설치
- **Linux**:
  ```bash
  curl -fsSL https://get.docker.com | sh
  ```

### 실행

```bash
curl -L https://raw.githubusercontent.com/pure-night/PocketRisu-server-mode/server-mode/docker-compose.yml -o docker-compose.yml
docker compose up -d
docker tag ghcr.io/pure-night/pocketrisu-server-mode:latest ghcr.io/pocketrisu/pocketrisu:server-mode
```

브라우저에서 `http://localhost:6001`로 접속합니다.

### 업데이트

```bash
docker compose pull && docker compose up -d
docker tag ghcr.io/pure-night/pocketrisu-server-mode:latest ghcr.io/pocketrisu/pocketrisu:server-mode
```

### 데이터 위치

채팅, 캐릭터 등 모든 데이터는 Docker 볼륨(`risuai-save`)에 저장됩니다. 업데이트해도 데이터는 그대로 유지됩니다.


---

## 3. Git Clone

소스 코드를 직접 받아 빌드합니다. Node.js 22.12 이상과 pnpm이 필요합니다.

```bash
git clone -b server-mode https://github.com/pure-night/PocketRisu-server-mode.git
cd PocketRisu-server-mode
pnpm install
pnpm build
node server/node/server.cjs
```

브라우저에서 `http://localhost:6001`로 접속합니다.

서버는 `pnpm runserver`가 아니라 `node`로 실행해야 합니다.

### 업데이트

```bash
git pull
pnpm install
pnpm build
# 서버 재시작
node server/node/server.cjs
```


---

## 설치한 뒤

- 기존 PocketRisu에서 쓰던 `save` 폴더나 볼륨을 그대로 사용할 수 있습니다.
- 초기 실행 및 사용법은 [서버 모드 가이드](server-mode.md)를 참고하세요.


---

← [README로 돌아가기](../../i18n/README.ko.md)
