# Implementation notes

[中文](../实现说明.md) | **English**

For people who want to understand the details or take part in development. The introduction for users is in the [README](../../README.en.md), and the permission semantics of each connection type are in [Connection types](connection-types.md).

## Code structure and verification

`warden-core` is a reusable Rust library, and `warden-gateway` is a command-line program that reuses it. The desktop interface (`app/`, Tauri + SolidJS) links the same library into its own process and runs it there, and pages reach the admin API by forwarding through the interface shell. The gateway's library and command-line program are in the same Cargo package, with sources in `rust/src/`; the interface shell is another package in the same workspace (`app/src-tauri`), and the two share one lock file.

The vault format is version 1: the key is derived with scrypt (N=131072/r=8/p=1), the whole vault is encrypted with AES-256-GCM, and it is saved in `vault.json`; audit records are in the SQLite file `audit.db`. Each data directory allows only one gateway process to write; after quitting and reopening, unlocking is still required. SQL allows only one statement at a time, the semicolon check stays conservative, and a semicolon inside a string is expressed with `CHAR(59)`.

```bash
cargo test
node scripts/test-rust-backend.mjs  # runs cargo build --release first; 7799 must be free
node scripts/test-rust-service.mjs  # macOS: dedicated 7799 launchd test agent, cleaned up at the end
```

The entry points for the gateway, the interface component tests and the real-gateway smoke test are in [Testing](testing.md). CI automatically runs the gateway's format, clippy, unit and protocol integration checks, as well as the interface's type check, component tests and the clippy of the interface shell.

The integration tests use a temporary directory, protocol fixtures and the official MCP client, and cover cross-reading of the v1 vault format (`scripts/legacy-vault.mjs` writes and reads back in the same format with an independent implementation), permissions and auditing, MySQL read-only transactions, Redis AUTH/SELECT, SSH passwords / encrypted private keys and three layers of jump hosts. The command line uses `target/release/warden-gateway` directly.

### Setting up a token again and the configuration scope

Clicking "Connect" in the AI token list configures the global MCP for the selected tool again. The text of a new token is stored in the existing encrypted vault; reading it requires verifying the master password again and is recorded in the audit log, and the ordinary list does not return the text. Tokens issued by early versions stored only a digest, so the text cannot be restored; you can paste the token saved at the time or issue another one, and existing authorisations do not become invalid automatically.

Setup is global by default; the manual command also uses `--scope user`, which applies to all projects of the current user on this machine. An existing project-level configuration of the same name may override the global configuration and needs to be checked in the AI tool. After configuration is added from outside, it is recommended to quit an existing Claude Code session and resume it with `claude --continue`, then check `/mcp`. See the [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp).

SSH is read-only by default: only the built-in view commands run, with limits on their arguments; specific extra commands can be allowed on top (matched by prefix), or commands left unrestricted. Command-word prefix matching and the blocking of shell metacharacters are only gateway restrictions and do not make a system sandbox; use them together with a low-privilege remote account.

### How global AI tool setup is implemented

`rust/src/integrations.rs` is responsible for detection at fixed locations and for merging configuration. It does not execute a shell and does not scan user files recursively. Claude Code is written to `mcpServers` in `~/.claude.json`, Cursor to `~/.cursor/mcp.json`, Codex to `~/.codex/config.toml` (respecting `CODEX_HOME`), and VS Code to `Library/Application Support/Code/User/mcp.json` (`servers`) of the default local user on macOS.

Detection returns only the tool name, the source, the configuration path and whether Warden is present; it does not return the configuration text or the token. Writing configuration requires an unlocked admin session, a valid unrevoked token and a matching configuration revision value; a malformed file, a symbolic link and a concurrent change are all refused rather than overwritten. New files and backups have permission 0600, and the temporary file is synced and then replaced atomically. TOML keeps its comments; JSON/JSONC is tidied into standard JSON, with the original comments kept in the backup. The token in the tool is stored in the static authentication configuration that the tool supports, and locking / revoking is still enforced by the gateway in real time.

This is setup of the default user configuration on this machine. It does not guarantee automatic recognition of portable installations, custom configuration directories or remote execution environments; a tool that is not detected can still be selected and have the default configuration written. Finding only leftover configuration is flagged separately. For a non-default VS Code Profile or a custom Agent harness, check its actual MCP source. An AI session that is already open may need to be restarted or reconnected, and enabling confirmed in the tool; a successful write does not mean the client has connected successfully.

The automated protocol tests set `WARDEN_CLIENT_HOME` to point to a temporary AI configuration root (disabling detection of real paths), together with a separate `WARDEN_HOME` / 7799 gateway. Tests never call writes to the real user configuration.

Format references: [Claude Code](https://code.claude.com/docs/en/mcp), [Cursor](https://cursor.com/docs/context/mcp), [Codex](https://developers.openai.com/codex/mcp/), [VS Code](https://code.visualstudio.com/docs/copilot/customization/mcp-servers).

### SSH identity and MCP configuration backups

SSH host fingerprints use TOFU and are stored in the encrypted vault, and verification comes before credentials are sent; on the first connection the fingerprint still needs to be checked through a trusted channel. The Settings page provides an entry point to view fingerprints and to remove them after verifying the master password. On macOS the jump host transport does not expose a local TCP listener, and the Unix socket adapter for MySQL verifies the identity of the connecting process; on Windows it uses a short-lived loopback listener instead, which likewise accepts only connections from the gateway's own process.

For MCP configuration, each tool keeps only the most recent backup. The backup does not keep the Warden entry and its old token, and after restoring the other configuration you can set up again inside the app. Multiple backups produced by early versions are cleaned up the next time the corresponding tool is configured successfully. Tests do not scan or modify the real user configuration directories.

### Keychain unlock

The Keychain used is the current user's macOS login keychain, and the record is bound to the vault directory and a random salt. System authentication is invoked every time before reading; it does not unlock automatically or return the master password to the interface. A failed write does not affect creating the vault or unlocking by hand, and an error message is shown. Tests set `WARDEN_KEYCHAIN_MODE=disabled` and do not access the real login keychain.

The interface of early versions had "Keep running after quit" (installing the gateway as a launchd background service). Now the app stays in the background anyway after the window is closed, so this option has been removed; at startup, the background service left by an early version is uninstalled automatically. The command-line gateway still keeps subcommands such as `service install`.

### Connection types

There are 12 connection types in total: MySQL, MariaDB, PostgreSQL, SQLite, SQL Server, ClickHouse, MongoDB, Redis, Elasticsearch, OpenSearch, HTTP API and Linux SSH; MySQL, MariaDB and Redis can turn on TLS. For the permission semantics and limits of each type, "Connection types" is authoritative. All types go through the same token scope, lock and audit checks, and a new connection is read-only by default.

- MariaDB reuses the MySQL native protocol and read-only rules.
- The native PostgreSQL driver supports password / SCRAM, a single SQL statement, read-only transactions and TLS; query values keep precision as text.
- SQLite uses a file that already exists on this machine and does not create databases; native read-only opening, query_only and authorizer restrictions forbid ATTACH, loading extensions, file functions and dangerous PRAGMAs.
- MongoDB uses the official Rust driver and supports direct connection to specified nodes, password / SCRAM, an authentication database and TLS, as well as find, aggregate, count, listCollections, insertOne, updateMany and deleteMany. SRV, automatic replica set discovery and SSH jump hosts are not supported for now; aggregation output and server-side JavaScript are forbidden without exception.
- ClickHouse uses the HTTP / HTTPS SQL interface, with default ports 8123 / 8443; read-only requests carry the server's readonly=1. Queries cannot override the output format, runtime settings or export to a file.
- Elasticsearch / OpenSearch use HTTP / HTTPS and Basic Auth, with default port 9200. Read-only opens only search, count, document reads and specified metadata endpoints; read-write connections support structured CRUD requests. No external URLs, proxies, redirects or custom query parameters.

Except for SQLite and MongoDB, connections of the network types can all be reached through SSH jump hosts of up to three hops. When TLS is on, the certificate and host name are verified, and no switch to skip verification is provided. Using a read-only / least-privilege account on the server is recommended: Warden's statement policy is not a sandbox for database user-defined functions, external plugins or server privileges.

The call formats and examples are in [Connection types](connection-types.md). Regression: `cargo test --locked`, `node scripts/test-extra-connectors.mjs`, `node scripts/test-rust-backend.mjs`. The scripts use a temporary vault, a 7799 gateway and local protocol mock services, and do not touch real credentials; the versions, certificates and account policies of the various real deployments have not been verified one by one.

## Packaging

Run all three commands from the repository root; output goes to `dist/`. All of them need a Rust toolchain and Node 22.13+. The build copies only code and dependencies, never `~/.warden` or SSH private keys. For a release, `.github/workflows/release.yml` runs the same scripts on the three platforms.

| Platform | Command | Also needs | Output |
|---|---|---|---|
| macOS (Apple Silicon, 14 or later) | `npm run package:app:macos` | Xcode Command Line Tools | A DMG containing Warden.app and the usage notes |
| Windows 10 / 11 (x64) | `npm run package:app:windows` | Rust's MSVC toolchain, NASM and Strawberry Perl (to build OpenSSL from source); Inno Setup 6 for the installer | An installer and an archive |
| Linux (x64, experimental) | `npm run package:app:linux` | The system libraries Tauri depends on; package names are on the `apt-get install` line of the linux job in `release.yml` | A `.deb` of the app |

Each platform also gets a "standalone gateway" archive (`warden-gateway-<version>-…`) with the full command-line gateway, including `serve` and `service`. The program of the same name inside the installers is a client only: it sends requests to the running Warden.

Signing: macOS uses a local ad-hoc signature, with no Developer ID signature and no Apple notarization; Windows has no code signature. Both are blocked by the system on first launch. The Windows installer installs for the current user only, needs no administrator rights, and keeps the data directory on uninstall. The Linux interface has not been verified on a real Linux desktop.
