# Warden · A local access gateway for AI coding tools

[中文](README.md) | **English**

**Let your AI coding assistant query databases and read server logs without handing it the passwords.**

Warden is a gateway that runs on your own computer. Database and server credentials go into Warden only, encrypted on disk. The AI tool gets a token and reaches everything through Warden, which allows or refuses each request according to the rules you set per connection, and records every access.

It works with Claude Code, Cursor, Codex and VS Code, and runs on macOS and Windows. The Linux build is experimental.

> The interface is available in English and Chinese (Settings → Language; it follows the system language by default). The screenshots below show the Chinese interface.

**[Download](https://github.com/dushuning/warden/releases/latest)** · [Getting started](#getting-started) · [What it protects against, and what it does not](#what-it-protects-against-and-what-it-does-not)

<p align="center">
  <img src="docs/screenshots/connections.png" width="820" alt="Connection list: address, environment tag, permission, number of tokens with access and last use for each connection" />
  <br />
  <sub>Connections: each one has its own permission, and new ones are read-only by default</sub>
</p>

<p align="center">
  <img src="docs/screenshots/approval.png" width="820" alt="Write approval dialog: which token wants to run which command on which connection, with 30 seconds for a person to allow or refuse" />
  <br />
  <sub>Write approval: the AI asks before it changes anything, and the request is refused if nobody answers within 30 seconds</sub>
</p>

<p align="center">
  <img src="docs/screenshots/audit.png" width="820" alt="Audit log: every statement the AI ran, grouped by task, including refused writes" />
  <br />
  <sub>Audit: every access is recorded, including refused ones, and work on one task across several connections is grouped together</sub>
</p>

The screenshots use demo data.

## Why

When an AI assistant helps investigate a production problem, the usual setup is to put the database password straight into the AI tool's configuration. That has three problems:

- The AI holds the password, so it can connect to the database directly and bypass any restriction.
- The AI can run whatever it wants, including statements that delete or change data.
- Afterwards, there is no record of what it did.

Warden answers each of them:

- **The AI never gets the credentials.** Passwords and private keys are stored encrypted in a local vault, and the AI holds only a token. A leaked token can be revoked on its own, without changing the database password.
- **Each connection limits what can be done.** New connections are read-only by default. You can restrict which commands may run over SSH and which tables and columns are off limits in a database, and you can require a person to approve each write.
- **Every access is recorded,** including refused requests. The audit record is written first, and the request runs after.

## How it works

```
AI tool ──token──▶ Warden (127.0.0.1) ──credentials──▶ database / server
                     │
                     ├─ check the token, apply rate limits
                     ├─ decide whether this operation is allowed on this connection
                     ├─ ask a person to approve, when required
                     ├─ write the audit record
                     └─ run it and return the result to the AI
```

AI tools connect over MCP (the common protocol AI tools use to call external functions). Tools without MCP support can use the command line, which goes through the same entry point with identical permission checks and auditing.

## Features

- **12 connection types**: MySQL, MariaDB, PostgreSQL, SQLite, SQL Server, ClickHouse, MongoDB, Redis, Elasticsearch, OpenSearch, HTTP APIs, and Linux servers over SSH
- **Encrypted vault**: the key is derived from the master password with scrypt, and the whole vault is encrypted with AES-256-GCM. On macOS it can be unlocked through the Keychain
- **Read-only protection**: Warden checks each statement, and where the database supports it, the database itself also refuses writes (read-only transactions and similar)
- **SSH command limits**: three modes, namely view only, a custom command allowlist, and unrestricted
- **Human approval for writes**: for all connections or for individual ones. A request is refused if nobody approves it within 30 seconds
- **Tokens**: limited to chosen connections, optionally narrowed to read-only, with optional expiry, and can be disabled or revoked
- **Jump hosts**: up to three hops, without opening a port on your machine
- **Audit**: time, token, connection, the original statement, result and duration, with filtering and export
- **One-click setup**: writes the configuration into the AI tool's global config file and backs the file up first

## What it protects against, and what it does not

Please read this section before using Warden.

**Warden protects against** AI mistakes, AI overreach, and having no record afterwards.

**Warden is not a sandbox.** It runs on the same computer and under the same user as the AI tool, so it cannot do the following:

- **It cannot stop an attacker who already controls your computer.** While the vault is unlocked, the key is in the memory of the Warden process. Malware that can read another process's memory can obtain it.
- **The audit log is not encrypted and is not tamper-proof.** `audit.db` is an ordinary local file. Local programs, including the AI's own terminal, can modify or delete it.
- **SSH command limits check the text of the command. They are not system-level isolation.** If a custom allowlist contains programs that can run other commands, such as `find`, `awk`, `sed` or `xargs`, the AI can use them to run commands outside the list. The real limit belongs on the server: a low-privilege account, plus sudo rules that allow only specific commands.
- **The strength of read-only depends on the connection type.** MySQL, PostgreSQL, SQLite and ClickHouse enforce it in the database, which is stronger. SQL Server is weaker. Redis, MongoDB, Elasticsearch and HTTP APIs rely on Warden's rules alone. The most reliable read-only setup is an account that only has read permission in the first place.
- **The token is stored in plain text in the AI tool's config file.** If it leaks, the damage is limited to what that token is allowed to do, but it is not zero.
- **The server fingerprint recorded on the first SSH connection does not prove the server's identity.** Verify it through a trusted channel.
- **In-app updates trust the release process of this project.** An update is installed only if it is signed with the project's signing key, but that key is stored on GitHub and used by the release workflow: if the project's GitHub account were taken over, the attacker could publish a signed malicious version. If you would rather not take that on, turn off automatic checks in Settings and install updates by hand after checking them yourself.

Permission details for each connection type are in [Connection types](docs/en/connection-types.md). To report a security issue, see [SECURITY.en.md](SECURITY.en.md).

## Install

Installers are on the [Releases](https://github.com/dushuning/warden/releases) page.

| System | Download |
|---|---|
| macOS (Apple Silicon, 14 or later) | `.dmg` |
| Windows 10 / 11 (x64) | `-setup.exe` |
| Linux (x64) | `.deb` (Debian / Ubuntu family). **Experimental**: the interface has not been verified on a real Linux desktop |

The installers are not signed. The macOS build is not notarized by Apple and the Windows build has no code signature, so the system blocks the first launch and you have to allow it manually. Each file has a `.sha256` next to it for verification.

Once installed, Warden tells you when a new version is available. On macOS and Windows you can update from inside the app (on Linux it only tells you, and you download and install it yourself). The download is checked against its signature before anything is installed. Automatic checks can be turned off in Settings. This starts with 1.2.0; from 1.1.0 you need to update by hand once.

Platform differences: Keychain unlock and auto-lock exist on macOS only. The Linux build also has no launch-at-login.

## Getting started

1. **Set a master password.** You set it on first launch, at least 8 characters. **The master password cannot be recovered.** If you forget it, the vault cannot be opened and the only option is to delete the data directory and start over. On macOS you can also save it to the Keychain and unlock with the system's identity check afterwards.
2. **Add a connection.** On the Connections page (「连接」), click 「新增连接」, enter the address and account, keep the default read-only setting, then test the connection and save. For a first try, use a test environment and a low-privilege account.
3. **Issue a token and connect an AI tool.** On the AI Tokens page (「AI 令牌」), click 「接入 AI」 and choose which connections this token may access. Then pick Claude Code, Cursor, Codex or VS Code and click 「一键全局接入」. AI sessions that are already open need to reconnect to MCP.
4. **Have the AI run one query, then check the audit log.** Ask the AI for a simple query and confirm on the Audit page (「审计」) that the access was recorded.

A few things to know:

- Closing the window only hides it. Warden stays in the tray (menu bar) and keeps working. Quitting Warden stops the gateway too.
- Warden is locked after every restart, and all AI requests are refused until you unlock it.
- Data lives in `~/.warden` (`%USERPROFILE%\.warden` on Windows). Connections and tokens are encrypted in `vault.json`, and audit records are in `audit.db`. To back up, quit Warden and copy this directory.

More detailed steps and feature notes: [macOS](docs/en/macos-guide.md) · [Windows](docs/en/windows-guide.md).

## Connecting an AI tool

The recommended way is the one-click setup described above. Warden detects common install and config locations and writes to the current user's global configuration. If a Warden entry already exists, it asks before updating. Other servers in the file are kept, and the original file is saved as a backup.

Manual alternative (Claude Code):

```bash
claude mcp add --scope user --transport http warden http://127.0.0.1:7788/mcp --header "Authorization: Bearer <token>"
```

For tools without MCP support, use the command line (`warden-gateway` ships with the installer, next to the app binary; it only sends requests to the running Warden): `WARDEN_TOKEN=<token> warden-gateway sql <connection name> "<SQL>"`.

## How this project is developed

I designed this project on my own and built it with the help of AI coding assistants. I am responsible for the requirements, the design trade-offs, verification and releases. The `CLAUDE.md` file in the repository holds the project description and constraints for the AI assistant.

## License

[MIT](LICENSE)

---

The rest is for people who want to build Warden themselves or contribute.

## Running from source

You need a Rust toolchain and Node 22.13+.

```bash
npm install                 # development only: protocol fixtures for backend integration tests, and packaging scripts
cargo build --release       # the command-line gateway, warden-gateway
cd app && npm install
npm run dev                 # desktop app (Tauri + SolidJS) in an isolated environment: port 7799 and a temporary data directory
```

The gateway can also run in the foreground without the app: `npm start` (or `target/release/warden-gateway serve [port]`, default 7788). If you would rather not build it, the Releases page has a "standalone gateway" archive for each platform (`warden-gateway-<version>-…`); the program of the same name inside the installers is a client only and has no `serve`. Set the `WARDEN_HOME` environment variable to change the data directory.

Test entry points are in [Testing](docs/en/testing.md). Code structure, the vault format, and how each AI tool's configuration is written are covered in [Implementation notes](docs/en/implementation.md).

## Packaging

Pushing a tag that starts with `v` makes GitHub Actions build packages on all three platforms and upload them to a draft release (see `.github/workflows/release.yml`). To package locally:

**macOS (Apple Silicon)**

```bash
npm run package:app:macos
```

Requires Apple Silicon macOS, Xcode Command Line Tools, a Rust toolchain and Node 22.13+. Output goes to `dist/`: a ZIP and a DMG, each containing Warden.app (the app and the command-line gateway) and the usage notes. Requires macOS 14+. The build uses a local ad-hoc signature, with **no Developer ID signature and no Apple notarization**, so the system blocks the first launch. The build copies only code and dependencies, never `~/.warden` or SSH private keys.

**Windows (x64)**

```bash
npm run package:app:windows
```

Requires x64 Windows 10/11, Rust (MSVC toolchain), Node 22.13+, NASM and Strawberry Perl (to build OpenSSL from source). Building the installer also needs Inno Setup 6. The installer installs for the current user only, needs no administrator rights, and keeps the data directory on uninstall. There is **no code signature**, so on first run you have to choose "Run anyway" in SmartScreen.

**Linux (x64, experimental)**

```bash
npm run package:app:linux
```

Requires x64 Linux, a Rust toolchain, Node 22.13+, and the system libraries Tauri depends on (for Debian / Ubuntu package names, see the `apt-get install` line of the linux job in `.github/workflows/release.yml`). Output goes to `dist/`: a `.deb` of the app and a separate archive of the command-line gateway. The interface has not been verified on a real Linux desktop.
