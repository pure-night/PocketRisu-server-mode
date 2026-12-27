<p align="center">
  <img src="../assets/pocketrisu-banner-1024.png" alt="PocketRisu — 셀프호스팅 AI 롤플레이 채팅 플랫폼" width="900" />
</p>

<h1 align="center">PocketRisu 서버 모드</h1>

<p align="center">
  <a href="../README.md">English</a> | <strong>한국어</strong>
</p>

<p align="center">
  <a href="https://github.com/pure-night/PocketRisu-server-mode/releases">
    <img alt="Latest Release" src="https://img.shields.io/github/v/release/pure-night/PocketRisu-server-mode?label=latest" />
  </a>
  <a href="https://github.com/PocketRisu/PocketRisu">
    <img alt="Based on PocketRisu" src="https://img.shields.io/badge/based%20on-PocketRisu-blue" />
  </a>
  <a href="../LICENSE">
    <img alt="License: GPL-3.0" src="https://img.shields.io/badge/license-GPL--3.0-green" />
  </a>
</p>

[PocketRisu](https://github.com/PocketRisu/PocketRisu)를 서버 기반으로 동작하도록 바꾼 fork입니다. 생성, 플러그인 실행, 후처리, 저장을 모두 서버에서 처리합니다.

PocketRisu를 바탕으로 다음 네 가지를 지키며 만들었습니다.

- 서버 중심
- 호환성
- 원본과 같은 사용감
- 서버의 장점


## 주의사항

- 아직 버그가 많을 수 있습니다.
- 원격 접속 시 Quick Tunnel(설정 > 원격 접속 > "원격 접속 열기")은 권장하지 않습니다. [원격 접속 가이드](../docs/ko/remote.md)에 안내된 방법을 사용하세요.
- 플러그인 v2는 권장하지 않습니다.
- 플러그인 중 실시간 게임은 권장하지 않습니다. 제대로 작동하지 않을 수 있습니다.
- Termux(안드로이드)는 지원하지 않습니다.
- 새로고침이 필요할 때는 브라우저 새로고침을 누르지 말고 홈 화면의 새로고침 버튼을 누르세요. 서버도 함께 새로고침됩니다.

  <img src="../assets/server-mode-refresh.png" alt="홈 화면의 새로고침 버튼" width="420" />


## 문서

- [설치 가이드](../docs/ko/install.md)
- [서버 모드 가이드](../docs/ko/server-mode.md)
- [원격 접속 가이드](../docs/ko/remote.md)
- [데이터 이전 가이드](../docs/ko/migration.md)


## 서버 모드에서 달라지는 점

- **서버에서 처리**: 프롬프트 조립, 모델 요청, 후처리, 저장을 서버에서 처리합니다.
- **플러그인도 서버에서 실행**: 모델 공급자, 일러스트 애드온 같은 플러그인이 서버 코어에서 실행되며, 권한 확인 창과 플러그인 창은 클라이언트에 표시됩니다.
- **상태도 서버 기준**: 재생성, 이어쓰기, 정지 동작이 모두 서버 상태를 따릅니다.
- **다중 채팅**: 다중 채팅 응답 처리가 가능하며, 여러 채팅에서 보낸 메시지를 차례로 처리합니다. 다음 채팅은 앞 채팅의 플러그인 작업까지 모두 끝난 뒤 시작합니다.
- **절전**: 1시간 동안 쓰지 않으면 서버 코어가 절전 상태가 되고, 접속하면 다시 켜집니다.
- **후처리 순서**: 답변 뒤에 실행되는 플러그인의 순서를 정하고, 여러 개를 동시에 실행할 수도 있습니다. 설정 > 플러그인의 "후처리 순서" 버튼을 눌러 켤 수 있으며, 기본은 꺼져 있습니다.

  <img src="../assets/server-mode-plugins.ko.png" alt="플러그인 탭의 후처리 순서 버튼" width="330" /> <img src="../assets/server-mode-post-order.ko.png" alt="후처리 순서 설정 창" width="420" />

RisuAI 호환성, 모델 공급자, 로어북, 백업, 번역 등 나머지 기능은 원본 PocketRisu와 동일합니다. 원본과 다르게 동작하는 부분은 [서버 모드 가이드](../docs/ko/server-mode.md#원본-pocketrisu와-다른-점)에 정리되어 있습니다.


## 버전

`PocketRisu 버전.서버 모드 번호` 형식을 따릅니다(예: `1.19.0.1`).


## 커뮤니티 및 문의

- 버그 제보 / 기능 요청: [GitHub Issues](https://github.com/pure-night/PocketRisu-server-mode/issues)
- 기여 방법: [CONTRIBUTING.md](../CONTRIBUTING.md)


## 라이선스

[GPL-3.0](../LICENSE) 라이선스를 따릅니다. [RisuAI](https://github.com/kwaroran/RisuAI)에서 파생된 [PocketRisu](https://github.com/PocketRisu/PocketRisu)를 기반으로 합니다.
