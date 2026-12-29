# Warden 1.1.0 · Windows guide

[中文](../Windows%20试用说明.md) | **English**

Warden is a local access gateway for AI: it keeps the credentials of 12 connection types for the AI, including MySQL, PostgreSQL, Redis, MongoDB, Elasticsearch and Linux (SSH), uses tokens to limit which connections the AI can access, and records the access.

The parts that work the same as the macOS version are not repeated; the differences are listed first below.

## Main changes in this version

- **Permissions of Linux connections are simpler: read-only, or read-only plus specific commands.** Of the three earlier permission modes, "Custom allowlist" was neither reading nor writing, and its list replaced the built-in view commands and was matched only by how each entry started: to allow one more restart command, the argument limits of every view command went away with it. Now the built-in view commands are always the base, and "Extra commands" are added on top of them; filling in nothing means read-only, the same thing it means for a database. There are two more switches, "Unrestricted commands" and "Allow sudo". "Allowed directories" and the old "sudo management of systemd services" have been removed. **Existing connections are adjusted automatically after the upgrade**: a connection that used a custom allowlist becomes read-only, and its old list is kept so that one click in the connection form puts it back as "Extra commands"; a connection whose list was empty, or that had allowed directories configured, is disabled, so check it and enable it again. Adjusted connections carry a "Permissions adjusted" tag in the list and each has a record in the audit log.
- **Connections and Audit are easier to search.** The permission and environment filters on Connections moved into a Filters panel, which also has a compact view; groups by type can be collapsed. Audit details open in a panel on the right, the up and down keys step to the neighbouring record, and a click outside the panel closes it; with no filter set, shortcuts for denied, failed and write operations appear above the list. Filters on Connections, AI tokens and Audit survive switching pages and are cleared on lock.
- **A token row shows what the token can do right now.** After the name, a single tag gives the highest access it has right now (for example "Up to: Unrestricted · sudo", with the token's own narrowing applied; nothing is shown when everything is read-only), and hovering over it lists the access per environment. Permission tags changed colour: grey for read-only, amber for read-write and extra commands, red only for unrestricted commands and sudo.
- **Fixes**: lists that occasionally fell back to stale data, requests that hung for ten seconds or more, an update dialog stuck on downloading, and "cannot reach the gateway" shown while a slow connection test was still running.
- **The interface can be switched to English.** "Settings" → "Language": Automatic, 中文 or English. The change takes effect at once without unlocking again, and the menu of the tray icon follows. The names you gave to connections, descriptions, groups and tokens are not translated.
- **Warden tells you about new versions and can update itself.** "Version … available" appears at the bottom of the sidebar; open it to read the release notes, and "Update now" downloads the update, checks its signature, installs it and reopens Warden. AI requests that are running are interrupted, and you need to unlock again afterwards. If you would rather Warden did not go online to check, turn off "Check for updates automatically" in Settings. This starts with 1.2.0, so the update from 1.1.0 is still installed by hand.
- **Refusal reasons and hints sent to the AI are now in English.** The AI still answers you in your language, and what is allowed or refused has not changed. Records from before the update stay as they were. Audit search matches the stored text, and in records written after the update the result notes are stored in English.
- **"Require approval for writes" can be required on a single connection only.** Edit the connection → "Require approval for writes": only writes on this connection need your confirmation each time, and other connections are not affected (read-only connections do not have this switch). The global switch in "Settings" is still there and means that all connections need confirmation. Connections with it on are marked "Writes need approval" in the list.
- **Connections can be grouped as you like.** Enter a "Group" name when editing a connection, and the list is split into sections by group; those with none go under "Ungrouped". When nothing is grouped it looks the same as before.
- **A connection row shows whether it has been used recently.** After the connection name there is now "Last used <date and time>", and hovering over it shows which token used it. Recording starts with this version; after upgrading it first shows "No usage yet".
- **The context menu of the tray icon has "Lock" directly**, without opening the window first.
- **The sidebar shows whether AI is accessing right now.** At "Gateway online" in the lower left, it shows "AI is active" while there are requests and "AI was just active" right after an access.
- **Lists can be operated with the keyboard.** Tab reaches every row of connections, tokens and audit records, and Return or Space equals a click; the details of an audit record can be opened with the keyboard.
- **A token that is about to expire has "Renew" right on its row** (from 7 days before expiry), without waiting for it to expire.
- **Several stricter checks that may refuse requests that used to pass**:
  - A read-only SQL Server connection no longer accepts SQL with comments (`--`, `/* */`); remove the comments.
  - On a read-only Elasticsearch / OpenSearch connection, queries accept only the two path forms `/_search` and `/<index>/_search` (the same goes for `_count` and `_field_caps`).
  - An HTTP API response over 256 KB is truncated as text (previously only JSON whose top level is an array was truncated); use parameters to narrow the range.
  - In the Linux restricted modes a single command is at most 16 KB.
- **The "Require approval for writes" switch is now stored in the encrypted vault.** Nothing changes in use; other programs on this machine cannot change it.
- **AI tools can now start before unlocking.** Previously, if Warden was still locked when an AI tool started, the tool could not connect, and it had to be reconnected by hand after unlocking. Now it can connect while locked too: any tool the AI calls at that point is told "locked", and it is usable right after unlocking. During lock the AI still cannot get the connection list and cannot perform any operation. When Warden is not open at all it still cannot connect; turning on "Open at login" in "Settings" is recommended.
- **Two new connection types: SQL Server and HTTP API.**
  - SQL Server: default port 1433, login by account and password. **Read-only is one notch weaker than on MySQL**: SQL Server has no read-only transactions, so Warden allows only a single SELECT / WITH query and runs it in a transaction that is always rolled back; for reliable read-only, give the connection a database account that has only read privileges. There is no `LIMIT`; limit the number of rows with `SELECT TOP (n)`. "Table and column restrictions" are not supported for now.
  - HTTP API: for internal systems with an API key (monitoring, CI, ticketing and so on). The connection stores the address and one authentication header; the AI gives only the method and path, and Warden adds the authentication header and sends the request. The AI cannot see the key and cannot send the request to another host. A read-only connection allows only GET and HEAD; the paths the AI can access can be limited in "More options". Some APIs change data even with GET, and Warden cannot tell.
- **MySQL, MariaDB and Redis can turn on TLS.** "Address" in the connection form has a new "TLS encryption" switch: when on, the server certificate and host name are verified, and if the other side does not support TLS the connection fails and does not quietly fall back to plaintext. Only certificates in the system trust store are trusted; for databases whose certificates are issued by a cloud vendor's own CA, install the CA certificate into the system first. MySQL / MariaDB cannot use TLS and a jump host at the same time; Redis can.
- **When changing a connection's address, you must enter the password again or verify the master password.** If you change the host, port, jump host or TLS while editing an existing connection and still want to keep the saved password or private key, a master password prompt appears on save and on "Test connection". Saved credentials are sent only to the address they were entered for; changing the address of a connection that other connections use as a jump host always requires verifying the master password. Changing only the name, description or permission is not affected.
- **Administrative operations are visible in the audit log.** Adding and deleting connections, changing access rules, issuing tokens, changing a token's scope, revoking, turning "Require approval for writes" on or off, and changing auto-lock now each leave an audit entry (it only says which items were changed, with no passwords). When an exported CSV is opened in spreadsheet software, content filled in by the AI is not executed as a formula.
- **Connecting AI goes more smoothly.** If the setup wizard finds there is no connection yet and you go and add one, after saving you are returned to the wizard to carry on, without choosing the tool again from the start; the last step of the first-use introduction can go straight to "Add first connection…". Fixed the problem that clicking "Connect AI…" from "Setup guide" did not open the wizard.
- **"Select" has moved.** Enter it from "⋯" at the end of a connection row or from the context menu, and the row you came in from is ticked automatically; while filtering, there is still an entry point above the list. Setting the environment, disabling, enabling and deleting in bulk work as before; when setting production or staging in bulk, connections that were writable are changed to read-only along with it.
- **Finding things is faster.** The type dropdown for a new connection is grouped into "Databases / Cache / Search engines / Servers" with icons; a token's authorised scope can be searched once there are 8 connections.
- **Keyboard operation is more reliable.** While a dialog is open, Tab moves only within the dialog and does not wander to the page behind it; when you reach a button, switch or dropdown with the keyboard there is a blue focus ring. In a dropdown the current item has a tick in front of it.
- **Status text is clearer in light mode.** Small text in the warning colour, such as "Denied", "Production" and "Read-only + 2 commands", has been darkened.
- **Connections can be reordered by dragging and filtered by environment.** Each row has a drag handle at the far left; hold it and drag up or down, and the order is saved. The title bar has a new environment filter, and typing a type or environment in the search box ("mysql", "ssh", "production") filters too.
- **Connections and tokens can be disabled temporarily.** "Disable" in "⋯" at the end of the row: the AI immediately can neither see nor access it, the configuration and authorisations are all kept, and "Enable" restores it at any time. Disabling a jump host also blocks the connections that go through it. Disabling a token is different from revoking it: it can be restored, and nothing needs to be reconfigured on the AI tool side.
- **See at a glance who a connection has been given to.** After the connection name it says how many tokens can access it, and hovering over it shows which ones; when no token can access it, it says so plainly.
- **Tokens can be renamed.** "Rename…" in "⋯"; it does not affect AI tools that are already connected.
- **The audit log can be filtered by environment and by a date range.** The filters are all gathered in "Filters" at the top right of the audit page; the conditions in effect are listed above the records and can be removed one by one. The environment is the tag at the time the access happened, and old records from before this version have no tag. "View audit records" is available directly in a connection's "⋯".
- **Database connections can deny the AI access to specified tables and columns.** Expand "Table and column restrictions" in the connection dialog: denied tables, one table name per line; unreadable columns, one `table.column` per line. A denied table is refused as soon as it appears in a statement; a denied column cannot appear in statements that involve that table, `SELECT *` can still be used, and these columns return `******`. It is reliable on read-only connections and can only play a supporting role on writable connections. Views and stored procedures that already exist in the database are outside the scope of the check.
- **Linux connections that restrict commands no longer refuse regular expressions inside quotes.** Forms such as `grep -E "a\|b"` and `grep -E '(x|y)$'` can now be run directly; redirection, `$()` and backticks outside quotes are still refused; `\"` cannot be written inside double quotes (when an argument contains double quotes, wrap it in single quotes), and `!` can only be followed by a space or `=`. Commands can be chained with `;`, `&&` and `||`, and as with pipes every stage must be within what is allowed. `uniq` has been added to the default view commands. Redis can use viewing commands such as `CLUSTER INFO` and `CLUSTER NODES`. **A note on extra commands:** if they include programs that can execute other commands, such as `find`, `awk`, `sed` or `xargs`, the AI can now execute commands that are not listed through them (such as `find … -exec`); previously these forms happened to be stopped because they contain braces.
- **Warden can be set to open at login.** Turn it on in "Settings" (off by default). After you log in to the computer, Warden opens automatically, still locked, and the AI can access only after unlocking.
- **Linux connections can generate sudo rules for the server.** For a connection with "Allow sudo" turned on, after "Test login" you can view a set of sudoers rules generated from the commands this connection can run; install them on the server as shown, and this account's sudo is limited to those commands.
- **The interface has a new foundation and looks largely the same.** Clicking the window's × now only hides the window, and Warden stays in the background and keeps working; to quit completely, use "Quit Warden" in the context menu of the tray icon.
- **Linux connections can let the AI use sudo.** "AI access" in the connection form has an "Allow sudo" switch. It only decides whether sudo can be used, and what can be done is still decided by which commands can run: on a read-only connection the AI can only **read** as root (look at logs, configuration, service status) and cannot change anything; with "Extra commands" filled in, the view commands and those commands can take sudo; with "Unrestricted commands" on it amounts to handing root to the AI, and it is confirmed once more before saving. For a connection that logs in with a private key, enter this account's password in the "sudo password" field; it can be left empty if the server has passwordless sudo configured.
- **Think through the scope before turning sudo on.** With "Allow sudo" on a read-only connection, the AI can read most of the files on this server. Account passwords, sudo rules and private keys are refused by default by file name, but this is only a check made on the text of the command, not a hard limit. When the server has content you do not want the AI to read, add it to "Denied paths" in "More options", or give this account only the necessary commands in the server's sudoers.
- **Adding a Linux connection takes less effort.** You can paste an ssh command, or pick a host from the local ssh configuration, and the address, user name, private key and jump host are filled in automatically; a jump host can be created in place from the dropdown. "Test login" tells you the login account, the groups it belongs to, and whether sudo can be used.
- **Environment tags gain "Staging".** As with "Production", it is read-only by default once selected, and changing it to writable needs another confirmation.
- **The dialog for write approval has been laid out anew.** The statement to be executed is placed first, and there is a countdown bar at the bottom; it is still refused automatically if not handled within 30 seconds, and Return does not allow.

## Differences from the macOS version

- **There is no Keychain unlock.** The master password has to be entered every time after opening or locking.
- **Closing the window is not quitting.** After you click the window's ×, Warden shrinks into the tray at the right of the taskbar, the gateway keeps working, and AI can be used as usual; left-click the tray icon to open the window again, and only right-clicking and choosing "Quit Warden" really quits, with the gateway stopping along with it. The tray icon may be tucked away under "∧".
- **There is no auto-lock.** The computer sleeping or locking its screen does not lock the vault; when needed, click "Lock" in the sidebar (Ctrl+L).
- **When accessing ClickHouse / Elasticsearch / OpenSearch over HTTPS through a jump host, the host must be a domain name**; entering an IP prompts you to enter a domain name instead. Connections that do not go through a jump host, or do not use TLS, are not affected.
- The program is not code-signed, and SmartScreen stops it once on first run (see below).

## Installing and starting

1. For 64-bit Windows 10 (1809 or later) or Windows 11.
2. **The installer is recommended**: double-click `Warden-<version>-windows-x64-setup.exe` and click Next all the way through. It installs for the current user only, does not need administrator rights, and creates a Warden shortcut in the Start menu (optionally on the desktop); open Warden from this shortcut afterwards.
   - **Upgrading**: run the new installer directly. It automatically closes the running Warden (including an old version), installs over it, and opens it again; connections, tokens, audit records and the master password all stay the same, and AI tools that are already connected do not need to be reconfigured. After it reopens, the master password has to be entered once more.
   - The interface needs the Microsoft Edge WebView2 runtime. Windows 11 comes with it, and Windows 10 generally already has it too; when it is missing, the installer goes online and installs it automatically. If it cannot be installed (no network connection), connect to the network and run the installer again.
3. If you do not want to install, you can use the archive: **first extract it completely** to a fixed location (for example `D:\Tools\Warden`), then run `Warden\Warden.exe` inside. Do not double-click to run it straight from the archive preview; the files in the `Warden` directory must stay together and must not be moved separately (`warden-gateway.exe` is for the command line and scripts, and the interface starts from `Warden.exe`). The archive does not install the WebView2 runtime for you.
4. If "Windows protected your PC" appears on first run, first confirm that the file was downloaded from this project's Releases page, then click "More info → Run anyway".
5. Uninstalling: uninstall Warden in "Settings → Apps" (a running Warden is closed automatically). Uninstalling does not delete the connections, tokens and audit records in `%USERPROFILE%\.warden`; delete this directory by hand when you are sure they are no longer needed.
6. Set the master password on first launch (at least 8 characters). The gateway ships with the app, and no development tools need to be installed.

## Master password and backup (please read this first)

- **The master password cannot be recovered.** Connections and tokens are all encrypted with the master password, and Warden has no back door; if you forget the master password, the vault can never be opened, and the only way is to delete `%USERPROFILE%\.warden` and configure from scratch.
- Please write the master password down separately in a safe place (such as a password manager).
- While you remember the master password, you can change it to a new password in "Settings → Security → Master password → Change…".
- Backup: after quitting Warden, copy the whole `%USERPROFILE%\.warden` directory. `vault.json` is encrypted with the master password; `audit.db` and the gateway log do not have this encryption and may contain SQL, commands and connection details, so a backup must be kept just as safe.

## Suggested order for trying it out

1. At the top of the Connections page there is a three-step guide card (add a connection → connect AI → verify the first access), which collapses automatically when done. Add a connection to a test environment, keep "Read-only" and "Mask sensitive columns" on at first, and click "Test connection" before saving.
2. Issue a token in "AI Tokens", ticking only this test connection at first.
3. In the setup dialog after issuing, choose the detected AI tool and click "Set up globally". Claude Code, Cursor, Codex and VS Code are supported; it configures all projects of the current user, with no need to run a command per project.
4. Have the AI run a simple query, and look at the operation and result in "Audit".
5. Try connection search, the permission filter, SSH extra commands, and "Edit" and "Revoke" on tokens.

For a first trial, use a test environment and a low-privilege account. "Read-only" is not the same as complete server isolation. For the permission details of each connection type, see "Connection types" in the same directory.

## Where AI tools keep their configuration

One-click setup writes the current user's global configuration:

| Tool | Configuration file |
|---|---|
| Claude Code | `%USERPROFILE%\.claude.json` |
| Cursor | `%USERPROFILE%\.cursor\mcp.json` |
| Codex | `%USERPROFILE%\.codex\config.toml` (when `CODEX_HOME` is set, that is used) |
| VS Code | `%APPDATA%\Code\User\mcp.json` |

- Detection only looks at common install locations, commands on PATH and the configuration files above; a tool that is not detected can still be selected and have the default configuration written. For portable versions and custom directories, use the manual method.
- If a `warden` configuration already exists, you are first asked whether to update it; other MCP servers are kept, and a backup without the Warden token is left.
- An open Claude Code session can be quit and resumed with `claude --continue`, then checked with `/mcp`; reconnect or restart other tools as the interface prompts.
- The token is stored in the local user configuration of the tool concerned; do not commit these configurations or backups to a code repository, show them in screenshots or send them to anyone else.

## Running and data

- After the window is closed Warden stays in the tray, and AI can be used as usual; after you quit from the tray menu the gateway stops, and the AI can no longer access. Before the app is unlocked, the gateway does not let the AI through either.
- If Warden is not open when an AI tool starts, the tool cannot connect: after opening Warden, type `/mcp` in Claude Code, select warden and then choose Reconnect; restart other tools once. When Warden is open but not yet unlocked, the tool can connect normally (a tool the AI calls at this point is told "locked"), and it is usable right after unlocking without reconnecting. To skip this step, turn on "Open at login" in "Settings".
- "Lock" pauses all AI access until it is unlocked again.
- Each person's data is stored independently in `%USERPROFILE%\.warden` on their own computer, and only the current Windows user can access this directory; the installer contains no connections or credentials, and there is no cloud sync.
- The local port is `127.0.0.1:7788`; if startup is reported to have failed, check whether another Warden or another program is already using this port.
- An SSH private key can be chosen from `%USERPROFILE%\.ssh`, or another file can be chosen; the gateway reads the content and stores it encrypted.
- For command-line usage see the "Setup guide" page in the app, which gives the PowerShell form.
- Working from home: when the target is a private address and cannot be reached, the error suggests "check that the VPN is connected".

## When it cannot connect, look at the diagnosis first

"⋯ › Diagnose…" on a token row puts the gateway status, whether the vault is unlocked, the validity of the token, whether each AI tool is configured, recent failures and a one-sentence conclusion together into a report. The report contains only the token prefix, connection names, configuration paths and failure categories, with no token text, passwords, SQL or raw remote errors, and can be copied and pasted straight into an issue.

The gateway log is opened from "Settings → Data → Gateway log".
