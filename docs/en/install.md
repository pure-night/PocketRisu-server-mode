<p align="center">
  <strong>English</strong> | <a href="../ko/install.md">한국어</a>
</p>

# Installation Guide

PocketRisu Server Mode can be installed in three ways.

- [1. Portable Package](#1-portable-package) — Pre-compiled binary. No Node.js required.
- [2. Docker](#2-docker) — Container environment. Chromium is included.
- [3. Git Clone](#3-git-clone) — Manual source build. For developers / advanced users.


## System Requirements

| Item        | Minimum             | Recommended                  |
| ----------- | ------------------- | ---------------------------- |
| **CPU**     | 1 core              | 2+ cores                     |
| **RAM**     | 2 GB (run only)     | 4+ GB (build included)       |
| **Disk**    | 2 GB                | 4+ GB                        |
| **Browser** | Chromium, Chrome, or Edge on the server machine | Downloaded on the first start if there is none (100–125MB, included in Docker) |
| **Node.js** | 22.12+              | (not required for portable/Docker) |


---

## 1. Portable Package

Download and run a pre-compiled binary. Supports Windows, macOS (Apple Silicon), and Linux (x64/ARM).

### Download

Get the file for your OS from the [Releases page](https://github.com/pure-night/PocketRisu-server-mode/releases).

| OS                      | File                                                   |
| ----------------------- | ------------------------------------------------------ |
| Windows (x64)           | `PocketRisu-server-mode-vX.X.X.X-win-x64.zip`          |
| macOS (Apple Silicon)   | `PocketRisu-server-mode-vX.X.X.X-macos-arm64.tar.gz`   |
| Linux (x64)             | `PocketRisu-server-mode-vX.X.X.X-linux-x64.tar.gz`     |
| Linux (ARM)             | `PocketRisu-server-mode-vX.X.X.X-linux-arm64.tar.gz`   |

### Run

**Windows**

Extract the zip and double-click `PocketRisu.exe`. A browser opens automatically at `http://localhost:6001`.

**macOS**

```bash
tar -xzf PocketRisu-server-mode-vX.X.X.X-macos-arm64.tar.gz
xattr -cr PocketRisu-server-mode-vX.X.X.X-macos-arm64
open PocketRisu-server-mode-vX.X.X.X-macos-arm64/PocketRisu.app
```

The `xattr` command is a one-time step to bypass the "Apple cannot verify" warning.

**Linux**

```bash
tar -xzf PocketRisu-server-mode-vX.X.X.X-linux-*.tar.gz
cd PocketRisu-server-mode-vX.X.X.X-linux-*
./start.sh
```

Open `http://localhost:6001` in your browser.

### Update

Click "Update Now" in the update popup on the home screen, or run the script below in the installation folder. Both download the latest release of this repository.

- **Windows**: Double-click `update.bat`
- **macOS / Linux**: `./update.sh`

Data in the `save/` folder is preserved.


---

## 2. Docker

Works anywhere Docker / Docker Desktop is installed.

> Using SidePocket with Docker needs Docker 29 or later. A Docker updated from an older version may still use the older image store even on 29 or later, and SidePocket cannot be installed there. You are fine if `docker info --format '{{.DriverStatus}}'` shows `containerd`.
>
> SidePocket's install script only accepts an image that carries the original PocketRisu name. The `docker tag` in the run and update commands below adds it.

### Install Docker

- **Windows / macOS**: Download and install [Docker Desktop](https://www.docker.com/products/docker-desktop/)
- **Linux**:
  ```bash
  curl -fsSL https://get.docker.com | sh
  ```

### Run

```bash
curl -L https://raw.githubusercontent.com/pure-night/PocketRisu-server-mode/server-mode/docker-compose.yml -o docker-compose.yml
docker compose up -d
docker tag ghcr.io/pure-night/pocketrisu-server-mode:latest ghcr.io/pocketrisu/pocketrisu:server-mode
```

Open `http://localhost:6001` in your browser.

### Update

```bash
docker compose pull && docker compose up -d
docker tag ghcr.io/pure-night/pocketrisu-server-mode:latest ghcr.io/pocketrisu/pocketrisu:server-mode
```

### Data Location

All data (chats, characters, etc.) is stored in the Docker volume (`risuai-save`). Updates do not affect it.


---

## 3. Git Clone

Download and build the source step by step. Requires Node.js 22.12+ and pnpm.

```bash
git clone -b server-mode https://github.com/pure-night/PocketRisu-server-mode.git
cd PocketRisu-server-mode
pnpm install
pnpm build
node server/node/server.cjs
```

Open `http://localhost:6001` in your browser.

Start the server with `node`, not `pnpm runserver`.

### Update

```bash
git pull
pnpm install
pnpm build
# Restart the server
node server/node/server.cjs
```


---

## After Installing

- An existing PocketRisu `save` folder or volume can be used as is.
- See the [server mode guide](server-mode.md) for first start and usage.


---

← [Back to README](../../README.md)
