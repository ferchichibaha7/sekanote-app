<p align="center"><img src="docs/logo.svg" width="88" alt=""></p>
<h1 align="center">sekanote</h1>
<p align="center">Notes as plain files that belong to you, in sync through your own Google Drive.</p>
<p align="center"><a href="https://sekanote.pages.dev"><b>Open in your browser</b></a> · <a href="https://github.com/ferchichibaha7/sekanote-app/releases/latest"><b>Download</b></a> · <a href="https://sekadev.pages.dev/#sekanote">Website</a></p>

![sekanote on a computer](docs/screenshot.png)

- **Type it or draw it.** Markdown, checklists, Mermaid diagrams, charts and math, or write by hand with a pen.
- **One click to sync.** Connect Google Drive and your notes follow you. sekanote only sees the files it creates or that you open with it.
- **A vault for each part of life.** Each vault is a normal folder of `.md` files. Keep work, school and home apart.
- **Find anything.** Full-text search, tags, `[[links]]`, backlinks and a graph of how notes connect.
- **Works with your AI.** A built-in MCP server lets Claude or another assistant read and write notes, only if you want it to.

## Install

- **Windows 10 and 11.** Get the `.exe` file from [Releases](https://github.com/ferchichibaha7/sekanote-app/releases/latest) and open it.
- **Ubuntu, Debian and similar.** Get the `.deb` file from [Releases](https://github.com/ferchichibaha7/sekanote-app/releases/latest) and open it.
- **Phone, tablet or Mac.** Nothing to install: open [sekanote.pages.dev](https://sekanote.pages.dev).

Windows may say “Windows protected your PC”, because the app is new and not signed yet. Choose **More info**, then **Run anyway**.

sekanote is free, with no account to make and no ads. An [anonymous count](src/count.js) shows how the app is used, never your notes. You can turn it off in Settings, and a copy you build yourself sends nothing. Read the [privacy page](https://sekadev.pages.dev/privacy).

## How it's made

The desktop app is Rust with [Tauri 2](https://tauri.app). The interface is TypeScript without a framework, and the web app uses the same one.

| Folder | What is in it |
|---|---|
| `src/` | The interface: editor, note rendering, graph, handwriting (`ink/`), and the design rules in `DESIGN.md` |
| `src/backend/` | What the web app uses in place of Rust: notes in the browser, and Google Drive |
| `src-tauri/src/` | The Rust side: notes and search (`vault.rs`), sync (`sync/`), the MCP server (`mcp.rs`) |
| `server/` | The small Cloudflare Worker that finishes Google sign-in for the web app. It stores nothing. |
| `tests/` | Tests for the interface and the Worker. The Rust tests are next to the Rust code. |

## Build it yourself

You need [Node.js](https://nodejs.org) 22 or later. For the desktop app, you also need [Rust](https://rustup.rs) and [Tauri's system packages](https://tauri.app/start/prerequisites/).

```sh
npm ci
npm run dev:web          # the web app, on your computer
npm run tauri dev        # the desktop app
npm run tauri build      # installers, in src-tauri/target/release/bundle
```

Run the tests:

```sh
npm run test:web
npm run test:ink
cd src-tauri && cargo test
```

Google Drive sync needs your own free Google client. For the desktop app, set `SEKANOTE_GOOGLE_CLIENT_ID` and `SEKANOTE_GOOGLE_CLIENT_SECRET` when you build. For the web app, see `wrangler.jsonc` and `scripts/`. For Android, see [ANDROID.md](ANDROID.md).

## Help out

Found a problem or have an idea? [Open an issue](https://github.com/ferchichibaha7/sekanote-app/issues). Code from other people isn't being accepted yet.

## Licence

Copyright © 2026-2027 Baha Ferchichi.

The code is free software under the [GNU Affero General Public License, version 3](LICENSE). You can use, study, change and share it. If you share your own version, or let people use it over a network, you must offer them its source code under the same licence.

The licence covers the code, not the names and logos of sekanote, sekadrop and sekadev. Please give your own version a different name and logo.

Made by [Baha Ferchichi](https://github.com/ferchichibaha7) at [sekadev](https://sekadev.pages.dev), which also makes [sekadrop](https://github.com/ferchichibaha7/sekadrop-app).
