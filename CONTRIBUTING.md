# Contributing to PocketRisu Server Mode

[한국어](#한국어)

This repository is a fork of [PocketRisu](https://github.com/PocketRisu/PocketRisu) reworked into server mode. It follows PocketRisu releases and keeps its own changes small, so please check where a change belongs before you start.

## Where to report

- **Server mode problems** — generation, plugins, or saving that behave differently because work runs in the server core: open an issue here.
- **Problems that also happen in the original PocketRisu** — report them to [PocketRisu](https://github.com/PocketRisu/PocketRisu/issues). Fixes made there reach this fork when the next release is merged.

When reporting, include the version shown on the home screen (for example `1.19.0.1`), how you run it (Docker, direct), how you connect (reverse proxy, Tailscale, …), the client device and browser, and any server log or browser console lines around the problem.

## Pull requests

- Open pull requests against the `server-mode` branch.
- For larger changes, open an issue first so we can agree on the direction.

## What we look for

- **Server only.** Work that server mode moved to the core stays there. Do not add a path that runs it in the browser instead when the core is unavailable.
- **Same results as the original.** Apart from where it runs, a feature should behave like the original PocketRisu. If it cannot, document the difference in `docs/server-mode/decisions.md`.
- **Existing data stays readable.** Do not change the save format. Users must be able to move between this fork and the original PocketRisu with the same save folder and backups.
- **Small difference from PocketRisu.** Change upstream code only where server mode needs it, so new PocketRisu releases can be merged.
- **Checks pass.** Use `pnpm`. Run `pnpm run check` and `pnpm test` (client and server tests) before opening the pull request.

---

## 한국어

이 저장소는 [PocketRisu](https://github.com/PocketRisu/PocketRisu)를 서버 모드로 바꾼 fork입니다. 원본 릴리스를 따라가면서 자체 변경 사항은 작게 유지하고 있으므로, 작업을 시작하기 전에 어느 쪽에 맞는 변경인지 먼저 확인해 주시기 바랍니다.

### 이슈를 남길 곳

- **서버 모드 문제** — 처리가 서버 코어에서 실행되면서 생성, 플러그인, 저장이 다르게 동작하는 경우에는 이 저장소에 이슈를 등록합니다.
- **원본 PocketRisu에서도 발생하는 문제** — [PocketRisu](https://github.com/PocketRisu/PocketRisu/issues)에 제보합니다. 원본에서 수정되면 다음 릴리스를 병합할 때 이 fork에도 반영됩니다.

제보할 때는 홈 화면의 버전(예: `1.19.0.1`), 실행 방식(Docker, 직접 실행), 접속 방식(리버스 프록시, Tailscale 등), 클라이언트 기기와 브라우저, 문제 발생 전후의 서버 로그나 브라우저 콘솔 로그를 함께 남겨 주시기 바랍니다.

### PR

- PR은 `server-mode` 브랜치로 보냅니다.
- 규모가 큰 변경은 먼저 이슈를 통해 방향을 맞춥니다.

### 기준

- **서버에서만 실행합니다.** 서버 모드에서 코어로 옮긴 처리는 코어에만 둡니다. 코어가 없을 때 브라우저에서 대신 실행하는 경로는 추가하지 않습니다.
- **결과는 원본과 같아야 합니다.** 실행 위치 외에는 원본 PocketRisu와 동일하게 동작해야 합니다. 그럴 수 없는 경우에는 `docs/server-mode/decisions.md`에 차이를 기록합니다.
- **기존 데이터는 계속 읽혀야 합니다.** 저장 형식을 바꾸지 않습니다. 같은 save 폴더와 백업으로 이 fork와 원본 PocketRisu를 오갈 수 있어야 합니다.
- **원본과의 차이는 작게 유지합니다.** 원본 코드는 서버 모드에 필요한 곳만 수정하여 원본의 새 릴리스를 병합할 수 있게 합니다.
- **검사를 통과해야 합니다.** `pnpm`을 사용하며, PR을 올리기 전에 `pnpm run check`와 `pnpm test`(클라이언트 및 서버 테스트)를 실행합니다.
