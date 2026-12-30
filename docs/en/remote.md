<p align="center">
  <strong>English</strong> | <a href="../ko/remote.md">한국어</a>
</p>

# Remote Access Guide

There are three ways to access PocketRisu Server Mode running on your PC from another device (smartphone, tablet, another PC).

- [1. Tailscale](#1-tailscale) — Private network (VPN). No domain needed. Recommended.
- [2. Reverse proxy](#2-reverse-proxy) — nginx, Nginx Proxy Manager, etc. For your own domain.
- [3. Cloudflare Tunnel](#3-cloudflare-tunnel) — Named tunnel on a Cloudflare account. For your own domain without opening ports.

> Quick Tunnel (Settings > Remote Access > "Open Remote Access") is disabled because it does not support SSE.


---

## 1. Tailscale

Builds a private network (VPN) accessible only from devices logged in with the same account. The URL persists across server restarts.

### Step 1: Install Tailscale

- PC: [tailscale.com](https://tailscale.com/)
- Smartphone: Search for "Tailscale" in App Store / Google Play
- Other PC: Same — [tailscale.com](https://tailscale.com/)

### Step 2: Sign in with the same account

Sign into the Tailscale app on the PC and on every device you'll access from, using the same account (Google, Microsoft, etc.).

### Step 3: Enable HTTPS sharing on the PC

In the terminal on the PC running PocketRisu, run once:

```bash
tailscale serve --bg http://localhost:6001
```

### Step 4: Access from another device

Open in a browser using this URL format:

```
https://your-pc-name.tail-something.ts.net
```

Find the exact address from your PC's entry in the Tailscale app's device list. Bookmark it in the browser, and from then on you only need to start the server on the PC to access from any device.


---

## 2. Reverse proxy

If you already run a reverse proxy (nginx, Nginx Proxy Manager, Caddy, etc.) with your own domain, forward it to `http://localhost:6001` (or the server's address) and use HTTPS.

If you forced response buffering on, turn it off for `/api/core/events`.


---

## 3. Cloudflare Tunnel

With a Cloudflare account and a domain on Cloudflare, create a named tunnel (Zero Trust > Networks > Tunnels) and route a hostname to `http://localhost:6001`. No port forwarding is needed, and the URL stays the same.


---

← [Back to README](../../README.md)
