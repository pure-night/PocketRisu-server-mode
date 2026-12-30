<p align="center">
  <a href="../en/remote.md">English</a> | <strong>한국어</strong>
</p>

# 원격 접속 가이드

PC에서 실행 중인 PocketRisu 서버 모드에 다른 기기(스마트폰, 태블릿, 다른 PC 등)에서 접속하는 방법은 세 가지입니다.

- [1. Tailscale](#1-tailscale) — 사설 네트워크(VPN). 도메인 불필요. 권장.
- [2. 리버스 프록시](#2-리버스-프록시) — nginx, Nginx Proxy Manager 등. 내 도메인으로 접속할 때.
- [3. Cloudflare 터널](#3-cloudflare-터널) — Cloudflare 계정으로 만드는 이름 있는 터널. 포트를 열지 않고 내 도메인으로 접속할 때.

> Quick Tunnel(설정 > 원격 접속 > "원격 접속 열기")은 SSE를 지원하지 않아 비활성화되었습니다.


---

## 1. Tailscale

같은 계정으로 묶인 기기끼리만 접근 가능한 사설 네트워크(VPN)를 구성해 접속합니다. 서버 재시작 후에도 URL이 유지됩니다.

### 1단계: Tailscale 설치

- PC: [tailscale.com](https://tailscale.com/)
- 스마트폰: App Store / Google Play에서 "Tailscale" 검색
- 다른 PC: 동일하게 [tailscale.com](https://tailscale.com/)

### 2단계: 같은 계정으로 로그인

PC와 접속할 모든 기기에서 동일한 계정(Google, Microsoft 등)으로 Tailscale 앱에 로그인합니다.

### 3단계: PC에서 HTTPS 공유 활성화

PocketRisu가 실행 중인 PC의 터미널에서 한 번만 실행:

```bash
tailscale serve --bg http://localhost:6001
```

### 4단계: 다른 기기에서 접속

브라우저에서 아래 형식의 주소로 접속:

```
https://내PC이름.tail어쩌구.ts.net
```

정확한 주소는 Tailscale 앱의 기기 목록에서 PC 이름으로 확인할 수 있습니다. 브라우저 즐겨찾기에 등록해 두면 다음부터는 PC에서 서버만 실행해 바로 접속할 수 있습니다.


---

## 2. 리버스 프록시

이미 내 도메인으로 리버스 프록시(nginx, Nginx Proxy Manager, Caddy 등)를 사용하고 있다면, `http://localhost:6001`(또는 서버 주소)로 전달하도록 설정하고 HTTPS로 접속합니다.

응답 버퍼링을 강제로 켜 둔 경우 `/api/core/events` 경로에서는 버퍼링을 끕니다.


---

## 3. Cloudflare 터널

Cloudflare 계정과 Cloudflare에 연결된 도메인이 있다면, 이름 있는 터널(Zero Trust > Networks > Tunnels)을 만들고 호스트 이름을 `http://localhost:6001`로 연결합니다. 포트포워딩이 필요 없으며 URL도 바뀌지 않습니다.


---

← [README로 돌아가기](../../i18n/README.ko.md)
