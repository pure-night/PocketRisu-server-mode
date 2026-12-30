<p align="center">
  <strong>English</strong> | <a href="../ko/server-mode.md">한국어</a>
</p>

# Server Mode Guide

Server mode builds prompts, calls the model, and runs plugins, triggers, and post-processing on the server.

- [How it works](#how-it-works)
- [First start](#first-start)
- [Remote access](#remote-access)
- [Differences from PocketRisu](#differences-from-pocketrisu)
- [Settings](#settings)
- [Going back to PocketRisu](#going-back-to-pocketrisu)


## How it works

The server runs PocketRisu's code in a headless Chromium, called the **core**. Clients send commands and show what the server sends back.

```
 Client browser (original PocketRisu UI)
   │ commands (HTTP)            ▲ progress, chat updates, data changes (SSE)
   ▼                            │
 PocketRisu server ── WebSocket ── Core (headless Chromium)
   saves data                        prompts, model requests,
                                     plugins, triggers, post-processing
```


## First start

1. Start the server. It starts the core by itself.
2. Open `http://localhost:6001` and set a password.
3. The core connects within about 90 seconds.

If there is no Chromium, Chrome, or Edge, Google's Chrome Headless Shell is downloaded into `browser/` in the install folder. If it does not start on a Linux server without a desktop, install one with `sudo apt install chromium`. To use a browser installed elsewhere, set `RISU_CORE_CHROMIUM` to its path.


## Remote access

Use Tailscale, a reverse proxy, or a Cloudflare named tunnel. Quick Tunnel is disabled because it does not support SSE. See the [remote access guide](remote.md).


## Differences from PocketRisu

- Sending is blocked while the core is not connected. Nothing is generated in the browser instead.
- One generation runs at a time; other chats wait in a queue.
- Not supported: Termux (Android).


## Settings

| Environment variable | Default | Description |
| --- | --- | --- |
| `RISU_CORE_CHROMIUM` | found automatically (`/usr/bin/chromium` in Docker) | Path to Chromium, Chrome, or Edge for the core |
| `RISU_CORE_LAUNCH` | on | `off` stops the server from starting the core |
| `RISU_UPDATE_CHECK` | on | `false` turns off the update check on the home screen |

Check the core with `GET /api/core/status` (login required).


## Going back to PocketRisu

Back up your data, then run the original PocketRisu with the same `save` folder or volume.


---

← [Back to README](../../README.md)
