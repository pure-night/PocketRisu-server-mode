<h1 align="center">PocketRisu Server Mode</h1>

<p align="center">
  <strong>English</strong> | <a href="i18n/README.ko.md">한국어</a>
</p>

<p align="center">
  <a href="https://github.com/pure-night/PocketRisu-server-mode/releases">
    <img alt="Latest Release" src="https://img.shields.io/github/v/release/pure-night/PocketRisu-server-mode?label=latest" />
  </a>
  <a href="https://github.com/PocketRisu/PocketRisu">
    <img alt="Based on PocketRisu" src="https://img.shields.io/badge/based%20on-PocketRisu-blue" />
  </a>
  <a href="LICENSE">
    <img alt="License: GPL-3.0" src="https://img.shields.io/badge/license-GPL--3.0-green" />
  </a>
</p>

A fork of [PocketRisu](https://github.com/PocketRisu/PocketRisu) reworked so the server does the processing. Generation, plugins, post-processing, and saving all run on the server.

It was built from PocketRisu keeping four things:

- Server-centered
- Compatibility
- Same experience as PocketRisu
- The server's advantage


## Cautions

- There may still be many bugs.
- Quick Tunnel (Settings > Remote Access > "Open Remote Access") is disabled because it does not support SSE. Use one of the methods in the [remote access guide](docs/en/remote.md).
- Plugin v2 is not recommended.
- Real-time games among plugins are not recommended. They may not work properly.
- Termux (Android) is not supported.
- When you need to refresh, don't use the browser's refresh; use the refresh button on the home screen. It refreshes the server too.

  <img src="assets/server-mode-refresh.png" alt="Refresh button on the home screen" width="420" />


## Documentation

- [Installation guide](docs/en/install.md)
- [Server mode guide](docs/en/server-mode.md)
- [Remote access guide](docs/en/remote.md)
- [Migration guide](docs/en/migration.md)


## What Server Mode Changes

- **Processing on the server**: Prompt building, model requests, post-processing, and saving run on the server.
- **Plugins on the server**: Plugins for AI calls, post-processing, and more run in the server core. Permission prompts and plugin windows are shown on the client.
- **Server-side state**: Reroll, continue, and stop follow the server.
- **Several chats**: You can send messages in several chats, and their replies are made in turn. The next chat starts once the plugins have finished all their work on the one before it.
- **Sleep**: After an hour without use the server core goes to sleep, and it wakes up when you connect.
- **Post-processing order**: Choose the order of the plugins that run after a reply, or run several at the same time. Turn it on with the "Post-processing order" button in Settings > Plugin; it is off by default.

  <img src="assets/server-mode-plugins.png" alt="Post-processing order button in the plugin tab" width="330" /> <img src="assets/server-mode-post-order.png" alt="Post-processing order window" width="420" />

Everything else — RisuAI compatibility, providers, lorebooks, backups, translation, and more — works as in PocketRisu. For what behaves differently, see the [server mode guide](docs/en/server-mode.md#differences-from-pocketrisu).

Plugins and external tools that modify `index.html` are supported. Only their display features apply; server and optimization features are not supported.


## Versions

Versions read as `PocketRisu version.server mode build`, for example `1.19.0.1`.


## Community & Contact

- Bug reports / feature requests: [GitHub Issues](https://github.com/pure-night/PocketRisu-server-mode/issues)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)


## License

[GPL-3.0](LICENSE). Based on [PocketRisu](https://github.com/PocketRisu/PocketRisu), which is derived from [RisuAI](https://github.com/kwaroran/RisuAI).
