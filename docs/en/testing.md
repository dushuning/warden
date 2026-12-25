# Testing

[中文](../测试说明.md) | **English**

Rust and Node 22.13+ are required. Run `npm ci` once in the repository root and once under `app/`.

All tests use only port 7799 and a temporary data directory, and do not touch the real gateway and vault on 7788.

## Gateway

```sh
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
npm run test:backend
```

After changing the parsing of restricted SSH commands (`policy::restricted_stages`, `policy::shell_words`), also run the differential test against real shells once by hand:

```sh
cargo test --locked -p warden-core --lib shell_differential -- --ignored --nocapture
```

It hands a fixed set of known attack forms and several thousand randomly generated command lines to whichever of sh, bash, zsh, dash, ksh, csh, tcsh and fish are installed on this machine, and checks two things: that content Warden considers to be inside quotes is not executed by any of the shells; and that the arguments Warden splits out match what a standard shell hands to the program. It takes about a minute and does not run by default. Shells that are not installed are skipped automatically, so passing on a machine that has only bash does not mean csh is fine; the result lists the shells that actually took part. Newly found attack forms must be added to `KNOWN_ATTACKS`, and newly involved characters must be added to `EXECUTION_PIECES`.

After changing the table structure, indexes or queries of the audit database, run the scale test once by hand:

```sh
cargo test --release --locked -p warden-core --lib audit_at_scale -- --ignored --nocapture
```

It generates 100,000 audit records in a temporary directory (about 40 MB, the amount of more than a year of heavy use), prints the time taken by each of the common operations of the audit page, and checks that indexed filters still use their indexes. The budget is set very wide: it is there to find problems like "a query no longer uses an index", not to catch fluctuations of a few milliseconds. It takes about ten seconds and does not run by default.

After changing the SQL Server connector (`data_connectors::sqlserver`), run it once by hand against a real SQL Server (the protocol fixtures do not include it, and it does not run by default):

```sh
docker run -d --name warden-test-sqlserver -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD='Warden-Fixture-1' \
  -p 127.0.0.1:14333:1433 mcr.microsoft.com/mssql/server:2022-latest
WARDEN_TEST_SQLSERVER=127.0.0.1:14333 WARDEN_TEST_SQLSERVER_PASSWORD='Warden-Fixture-1' \
  cargo test --locked -p warden-core --lib sqlserver_live -- --ignored --nocapture
docker rm -f warden-test-sqlserver
```

On Apple Silicon the image is amd64, so `docker run` needs `--platform linux/amd64`. It checks the conversion of the various column types, reads and writes, the three cases of the read-only protective transaction (a direct write, `ROLLBACK` first and then a write, and consecutive `COMMIT`s after a write), that error messages contain no password, and that an untrusted certificate is refused.

The last entry point runs, in order, the Rust unit tests, the release build of the gateway, the core protocol integration tests and the extra connector tests. The protocol fixtures use a temporary vault and local protocol mock services, and do not need real databases; the two integration suites occupy 7799 and cannot run in parallel.

`node scripts/test-rust-service.mjs` verifies the launchd background service of the old version (the new interface uninstalls it at startup). It uses a dedicated test label, may need the system to allow the related operations, is run only by hand on macOS, and is not part of the default CI.

The core integration script keeps the sequential scenarios that share state, to avoid port and fixture lifecycle conflicts caused by splitting them mechanically; newly added independent capabilities should preferably use separate suites.

## Interface (app/)

```sh
cd app
npm run check        # type check
npm test             # component and logic tests
npm run test:smoke   # smoke test against a real gateway (occupies 7799)
cd .. && cargo clippy --locked -p warden-app --all-targets -- -D warnings
cargo test --locked -p warden-app
```

- `npm test` runs with vitest in jsdom. The Rust-side channel, native menus and system dialogs are all replaced by test doubles (`app/tests/fakeGateway.ts`, `app/tests/harness.ts`), and no gateway is started. `app/tests/nsh.ts` provides the `open` / `app.press` / `app.waitFor` and similar interfaces that the old interface's tests used, and the cases ported from the old interface keep this style.
- `npm run test:smoke` really starts the in-process gateway and walks through the main read and write operations with exactly the same forwarding functions as the interface. Component tests cannot reach the "page → forwarding → gateway" segment, and this covers it.
- Running the development build by hand: `npm run dev` (through `scripts/isolated.mjs`, which always uses 7799 and a temporary data directory, disables the Keychain, and writes AI tool configuration to a temporary directory).
- Previewing the interface in a browser: `npx vite` starts the development server, and `app/tests/visual/mock.js` (a mock channel and fixture data) is injected before the page loads. This is only for manual or screenshot comparison and is not part of the automated tests.
- Screenshots of the real window are not automated (the terminal would need screen recording permission).

**When running a built bundle by hand on macOS, start it with `open`, and do not run the program file inside the bundle directly in a terminal**:

```sh
open "target/release/bundle/macos/Warden Next.app" --env WARDEN_HOME=<临时目录> --env WARDEN_PORT=7799 --env WARDEN_KEYCHAIN_MODE=disabled --env WARDEN_CLIENT_HOME=<临时目录>/ai-clients
```

The reason: macOS 26 records the menu bar icon of "a program run directly from a terminal" under the name of the terminal app. If the terminal app is turned off in "Allow in the Menu Bar", the icon is blocked, and this association stays on that app identifier for good. In particular, do not run a bundle with the official identifier `dev.local.warden` this way. The way `scripts/isolated.mjs` runs the program file directly is only for checks that do not care about the menu bar icon (such as the smoke test).

## Windows

Rust (the MSVC toolchain), Node 22.13+, NASM and Strawberry Perl (used to build OpenSSL from source) are required; building the installer also needs Inno Setup 6. The commands run in either Git Bash or PowerShell and are the same as on macOS.

- The integration tests build fixtures with Node's built-in `node:sqlite`, which prints an experimental feature warning that can be ignored.
- `scripts/test-rust-service.mjs` is launchd-only and is not run on Windows.
- debug and release each have to build OpenSSL from source once, so the first time is slow.
