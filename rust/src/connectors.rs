//! Each operation owns short-lived sockets and tunnels; credentials are never retained in a pool.
use crate::reasons;
use crate::{
    platform::{Adapter, PrivateStream},
    policy, text,
};
use anyhow::{Result, bail, ensure};
use mysql::{OptsBuilder, prelude::Queryable};
use serde_json::{Value, json};
use ssh2::Session;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpStream, ToSocketAddrs},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub(crate) const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
/// 每条连接可改的超时范围：太短会误伤正常查询，太长会长期占住工作线程。
pub const MIN_TIMEOUT_SECS: u64 = 5;
pub const MAX_TIMEOUT_SECS: u64 = 600;
/// Per-connection override of COMMAND_TIMEOUT: analytics warehouses and OLTP stores need different budgets.
pub(crate) fn command_timeout(c: &Value) -> Duration {
    c["timeoutSecs"]
        .as_u64()
        .map(|s| Duration::from_secs(s.clamp(MIN_TIMEOUT_SECS, MAX_TIMEOUT_SECS)))
        .unwrap_or(COMMAND_TIMEOUT)
}
pub(crate) const MAX_ROWS: usize = 2000;
pub(crate) const DEFAULT_ROWS: usize = 200;
/// Runtime-only request caps never enter saved connection definitions.
pub(crate) fn row_limit(c: &Value) -> usize {
    c["_rowLimit"]
        .as_u64()
        .map(|v| v as usize)
        .unwrap_or(DEFAULT_ROWS)
        .clamp(1, MAX_ROWS)
}
const MAX_OUTPUT: usize = 256 * 1024;
/// 单次结果的字节上限：行数限制挡不住少量超大字段，所有结构化连接器共用这一条。
pub(crate) const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const MAX_REDIS_REPLY: usize = 16 * 1024 * 1024;
/// The port a connection dials: the saved one, or the type's default when none was given.
/// Every connector and the save-time check read it through here, so "which port" and "is it a
/// valid port" cannot drift apart between them.
pub(crate) fn port(c: &Value) -> Result<u16> {
    let fallback = crate::catalog::connection_port(c);
    let value = c["port"]
        .as_u64()
        .or_else(|| c["port"].as_str().and_then(|s| s.parse().ok()))
        .unwrap_or(fallback as u64);
    ensure!(
        value > 0 && value <= u16::MAX as u64,
        reasons::port_out_of_range()
    );
    Ok(value as u16)
}
fn tcp(host: &str, port: u16, timeout: Duration) -> Result<TcpStream> {
    let deadline = Instant::now() + CONNECT_TIMEOUT;
    let mut last = None;
    for addr in (host, port).to_socket_addrs()? {
        match TcpStream::connect_timeout(
            &addr,
            deadline
                .saturating_duration_since(Instant::now())
                .max(Duration::from_millis(1)),
        ) {
            Ok(s) => {
                s.set_read_timeout(Some(timeout))?;
                s.set_write_timeout(Some(timeout))?;
                return Ok(s);
            }
            Err(e) => last = Some(e),
        }
    }
    match last {
        Some(error) => bail!(reasons::connect_failed(host, port, &error)),
        None => bail!(reasons::address_not_found(host, port)),
    }
}
/// Error texts from std, mysql, reqwest, tokio-postgres and mongodb that mean the packets never reached a host.
/// "Connection refused" is deliberately absent: it proves the host was reached.
const UNREACHABLE_MARKERS: &[&str] = &[
    "timed out",
    "connection timeout",
    "connect timeout",
    "no route to host",
    "network is unreachable",
    "host is unreachable",
    "host unreachable",
    "server selection",
];
/// Resolver failures are phrased differently per driver; all mean the name did not resolve on this Mac.
const DNS_MARKERS: &[&str] = &[
    "nodename nor servname",
    "failed to lookup",
    "name resolution",
    "no such host",
    "dns error",
    "address not found",
];
/// Names that only an intranet resolver knows; public-looking FQDNs get no VPN hint on a plain timeout.
const INTRANET_SUFFIXES: &[&str] = &[
    ".local",
    ".lan",
    ".internal",
    ".intranet",
    ".corp",
    ".home",
    ".localdomain",
];
/// RFC 1918, CGNAT 100.64/10 (Tailscale-style VPNs), link-local and IPv6 ULA ranges, or a dot-less / intranet-suffixed name.
fn intranet_host(host: &str) -> bool {
    let host = host.trim().trim_start_matches('[').trim_end_matches(']');
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => {
            let o = ip.octets();
            ip.is_private() || ip.is_link_local() || (o[0] == 100 && (64..128).contains(&o[1]))
        }
        Ok(std::net::IpAddr::V6(ip)) => {
            let first = ip.segments()[0];
            (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
        }
        Err(_) => {
            let lower = host.to_ascii_lowercase();
            !lower.is_empty()
                && (!lower.contains('.') || INTRANET_SUFFIXES.iter().any(|s| lower.ends_with(s)))
        }
    }
}
/// The Mac only dials the first hop; a jump chain fails there before the target is ever reached.
fn entry_host(c: &Value, all: &[Value]) -> String {
    policy::jumps(c, all)
        .ok()
        .and_then(|hops| hops.first().map(|hop| text(hop, "host").to_string()))
        .unwrap_or_else(|| text(c, "host").to_string())
}
/// Home-office users most often fail because the VPN is down. Naming that cause lets the AI
/// relay it to the user instead of retrying or blaming credentials. SQLite never touches the network.
fn network_cause(c: &Value, all: &[Value], detail: &str) -> Option<reasons::Reason> {
    if text(c, "type") == "sqlite" {
        return None;
    }
    let host = entry_host(c, all);
    let lower = detail.to_ascii_lowercase();
    let unreachable = UNREACHABLE_MARKERS.iter().any(|m| lower.contains(m));
    let unresolved = DNS_MARKERS.iter().any(|m| lower.contains(m));
    // The driver's own text travels as a value so nothing diagnostic is lost.
    if unresolved && host.parse::<std::net::IpAddr>().is_err() {
        Some(reasons::name_unresolved(detail, &host))
    } else if unreachable && intranet_host(&host) {
        Some(reasons::private_unreachable(detail, &host))
    } else {
        None
    }
}
/// How a failed attempt is reported, and whether the network explains it (callers use that to
/// tell the AI the target was never reached). Text from drivers and the operating system is not
/// ours to translate: it is passed on as the value of a reason.
pub fn failure(c: &Value, all: &[Value], error: &anyhow::Error) -> (reasons::Reason, bool) {
    let detail = format!("{error:#}");
    match network_cause(c, all, &detail) {
        Some(cause) => (cause, true),
        None => (
            reasons::of(error)
                .cloned()
                .unwrap_or_else(|| reasons::remote_failure(&detail)),
            false,
        ),
    }
}
/// Socket pairs have no address another process can connect to.
#[derive(Debug)]
pub(crate) enum Transport {
    Tcp(TcpStream),
    Private(PrivateStream),
}
impl Read for Transport {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Tcp(s) => s.read(buf),
            Self::Private(s) => s.read(buf),
        }
    }
}
impl Write for Transport {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Tcp(s) => s.write(buf),
            Self::Private(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Tcp(s) => s.flush(),
            Self::Private(s) => s.flush(),
        }
    }
}
// libssh2 reads and writes the descriptor itself, so the transport must expose the OS handle.
#[cfg(unix)]
impl std::os::fd::AsRawFd for Transport {
    fn as_raw_fd(&self) -> std::os::fd::RawFd {
        match self {
            Self::Tcp(s) => s.as_raw_fd(),
            Self::Private(s) => s.as_raw_fd(),
        }
    }
}
#[cfg(windows)]
impl std::os::windows::io::AsRawSocket for Transport {
    fn as_raw_socket(&self) -> std::os::windows::io::RawSocket {
        match self {
            Self::Tcp(s) => s.as_raw_socket(),
            Self::Private(s) => s.as_raw_socket(),
        }
    }
}
type VerifyHost<'a> = &'a dyn Fn(&Value, &[u8]) -> Result<()>;
struct Forward {
    stop: Arc<AtomicBool>,
    task: Option<thread::JoinHandle<()>>,
    stream: Option<PrivateStream>,
    /// Where an address-only driver (MySQL, HTTP) connects to enter the tunnel.
    address: Option<String>,
}
impl Drop for Forward {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        // The pump thread owns the adapter; joining it also removes the adapter's local entry.
        if let Some(task) = self.task.take() {
            let _ = task.join();
        }
    }
}
/// Pump both directions without blocking a read first; nested SSH handshakes need concurrent writes and reads.
fn forward(
    session: Session,
    host: &str,
    port: u16,
    mysql_adapter: bool,
    timeout: Duration,
) -> Result<Forward> {
    let mut channel = session.channel_direct_tcpip(host, port, None)?;
    let (local, remote, adapter) = if mysql_adapter {
        (None, None, Some(Adapter::open()?))
    } else {
        let (local, remote) = crate::platform::stream_pair()?;
        local.set_read_timeout(Some(timeout))?;
        local.set_write_timeout(Some(timeout))?;
        (Some(local), Some(remote), None)
    };
    let address = adapter.as_ref().map(|a| a.address().to_string());
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    session.set_blocking(false);
    let task = thread::spawn(move || {
        let mut stream = if let Some(stream) = remote {
            stream
        } else {
            let Some(adapter) = &adapter else {
                return;
            };
            let started = Instant::now();
            loop {
                if stopped.load(Ordering::Relaxed) || started.elapsed() >= CONNECT_TIMEOUT {
                    return;
                }
                match adapter.accept() {
                    Ok(Some(s)) => break s,
                    Ok(None) => {}
                    Err(_) => return,
                }
                thread::sleep(Duration::from_millis(2));
            }
        };
        if stream.set_nonblocking(true).is_err() {
            return;
        }
        let mut to_remote = Vec::new();
        let mut to_local = Vec::new();
        let mut buf = [0; 16384];
        let mut ended = false;
        while !stopped.load(Ordering::Relaxed) {
            if to_remote.is_empty() && !ended {
                match stream.read(&mut buf) {
                    Ok(0) => {
                        ended = true;
                        let _ = channel.send_eof();
                    }
                    Ok(n) => to_remote.extend_from_slice(&buf[..n]),
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                    Err(_) => break,
                }
            }
            if !to_remote.is_empty() {
                match channel.write(&to_remote) {
                    Ok(n) => {
                        to_remote.drain(..n);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                    Err(_) => break,
                }
            }
            if to_local.is_empty() {
                match channel.read(&mut buf) {
                    Ok(n) if n > 0 => to_local.extend_from_slice(&buf[..n]),
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                    Err(_) => break,
                }
            }
            if !to_local.is_empty() {
                match stream.write(&to_local) {
                    Ok(n) => {
                        to_local.drain(..n);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                    Err(_) => break,
                }
            }
            if channel.eof() && to_local.is_empty() {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        let _ = channel.close();
        drop(session);
    });
    Ok(Forward {
        stop,
        task: Some(task),
        stream: local,
        address,
    })
}
fn ssh(c: &Value, stream: Transport, verify: VerifyHost) -> Result<Session> {
    let mut session = Session::new()?;
    session.set_tcp_stream(stream);
    session.set_timeout(CONNECT_TIMEOUT.as_millis() as u32);
    session.handshake()?;
    let (key, _) = session
        .host_key()
        .ok_or_else(|| anyhow::anyhow!(reasons::ssh_no_host_key()))?;
    // Verification precedes password or private-key authentication, so a changed host gets no credentials.
    verify(c, key)?;
    if !text(c, "privateKey").is_empty() {
        session.userauth_pubkey_memory(
            text(c, "username"),
            None,
            text(c, "privateKey"),
            c["passphrase"].as_str().filter(|s| !s.is_empty()),
        )?;
    } else {
        session.userauth_password(text(c, "username"), text(c, "password"))?;
    }
    ensure!(session.authenticated(), reasons::ssh_auth_failed());
    Ok(session)
}
struct Endpoint {
    host: String,
    port: u16,
    timeout: Duration,
    stream: Option<PrivateStream>,
    socket: Option<String>,
    forwards: Vec<Forward>,
}
impl Endpoint {
    fn transport(&mut self) -> Result<Transport> {
        match self.stream.take() {
            Some(s) => Ok(Transport::Private(s)),
            None if self.forwards.is_empty() => {
                Ok(Transport::Tcp(tcp(&self.host, self.port, self.timeout)?))
            }
            None => bail!(reasons::jump_channel_used()),
        }
    }
}
impl Drop for Endpoint {
    fn drop(&mut self) {
        // Close downstream first, while its upstream is still alive.
        self.stream.take();
        while self.forwards.pop().is_some() {}
    }
}
fn endpoint(c: &Value, all: &[Value], verify: VerifyHost) -> Result<Endpoint> {
    let hops = policy::jumps(c, all)?;
    // The target's budget applies to every hop: a jump that stalls is the same failure to the caller.
    let timeout = command_timeout(c);
    let mut forwards: Vec<Forward> = Vec::new();
    for (i, hop) in hops.iter().enumerate() {
        let stream = if let Some(previous) = forwards.last_mut() {
            Transport::Private(
                previous
                    .stream
                    .take()
                    .ok_or_else(|| anyhow::anyhow!(reasons::jump_channel_unavailable()))?,
            )
        } else {
            Transport::Tcp(tcp(text(hop, "host"), port(hop)?, timeout)?)
        };
        let session = ssh(hop, stream, verify)
            .map_err(|e| reasons::jump_connect_failed(text(hop, "name"), format!("{e:#}")))?;
        let next = hops.get(i + 1).unwrap_or(c);
        forwards.push(forward(
            session,
            text(next, "host"),
            port(next)?,
            i + 1 == hops.len()
                && [
                    "mysql",
                    "mariadb",
                    "clickhouse",
                    "elasticsearch",
                    "opensearch",
                    crate::catalog::HTTP_API,
                ]
                .contains(&text(c, "type")),
            timeout,
        )?);
    }
    let socket = forwards.last().and_then(|f| f.address.clone());
    let stream = forwards.last_mut().and_then(|f| f.stream.take());
    Ok(Endpoint {
        host: text(c, "host").into(),
        port: port(c)?,
        stream,
        socket,
        forwards,
        timeout,
    })
}
pub fn run(c: &Value, all: &[Value], command: &str, verify: VerifyHost) -> Result<Value> {
    policy::check(c, command)?;
    if text(c, "type") == "sqlite" {
        return crate::data_connectors::sqlite(c, command);
    }
    if text(c, "type") == "mongodb" {
        return crate::data_connectors::mongo(c, command);
    }
    let mut endpoint = endpoint(c, all, verify)?;
    match text(c, "type") {
        "mysql" | "mariadb" => mysql_run(c, &endpoint, command),
        "postgres" => crate::data_connectors::postgres(c, endpoint.transport()?, command),
        "sqlserver" => crate::data_connectors::sqlserver(c, endpoint.transport()?, command),
        "clickhouse" | "elasticsearch" | "opensearch" => {
            crate::data_connectors::http(c, endpoint.socket.as_deref(), command)
        }
        crate::catalog::HTTP_API => {
            crate::data_connectors::http_api(c, endpoint.socket.as_deref(), command)
        }
        "redis" => redis_run(c, &mut endpoint, command),
        "ssh" => ssh_run(c, &mut endpoint, command, verify),
        _ => bail!(reasons::connection_type_invalid()),
    }
}
/// Groups whose members can read the system journal and most of /var/log without sudo.
const LOG_READER_GROUPS: &[&str] = &["root", "adm", "systemd-journal", "wheel", "sudo"];
/// Prints the login name and its groups: the two facts that decide what the AI can read.
const PROBE_IDENTITY: &str = "id -un; id -Gn";
/// Succeeds only when sudo needs no password; changes nothing on the server.
const PROBE_SUDO_PASSWORDLESS: &str = "sudo -n true";
/// Validates a password against sudo and runs no command.
const PROBE_SUDO_PASSWORD: &str = "sudo -S -p '' -v";
// Sized for the program-path probe: a full custom list is a few dozen short lines.
const PROBE_OUTPUT_LIMIT: usize = 16 * 1024;

/// Runs one probe command on an authenticated session. Nothing from the AI reaches this
/// function: callers pass the constants above, or `program_paths_probe`, whose only variable
/// part is program names from the connection's own settings, already limited to a plain
/// character set by policy.
fn probe(session: &Session, command: &str, password: Option<&str>) -> Result<(i32, String)> {
    let mut channel = session.channel_session()?;
    channel.exec(command)?;
    match password {
        Some(password) => send_password(&mut channel, password)?,
        None => channel.send_eof()?,
    }
    let mut bytes = Vec::new();
    Read::by_ref(&mut channel)
        .take(PROBE_OUTPUT_LIMIT as u64)
        .read_to_end(&mut bytes)?;
    channel.wait_close()?;
    Ok((
        channel.exit_status()?,
        String::from_utf8_lossy(&bytes).into_owned(),
    ))
}

/// A read-only lookup of where the server keeps each program, searching the directories sudo
/// itself searches. Prints `name=path` per program, with an empty path when it is not there.
fn program_paths_probe(programs: &[String]) -> String {
    format!(
        "for c in {}; do p=; for d in {}; do if [ -f \"$d/$c\" ] && [ -x \"$d/$c\" ]; then p=\"$d/$c\"; break; fi; done; echo \"$c=$p\"; done",
        programs.join(" "),
        policy::SUDOERS_SEARCH_DIRS.join(" "),
    )
}

/// sudoers rules matching this connection's command list, built from where this server really
/// keeps the programs. Best effort like the other probes: no rules is not a failed login.
fn ssh_sudoers(c: &Value, session: &Session, account: &str) -> Option<Value> {
    let programs = policy::sudoers_programs(c);
    if programs.is_empty() {
        return None;
    }
    let (_, output) = probe(session, &program_paths_probe(&programs), None).ok()?;
    let paths = output
        .lines()
        .filter_map(|line| line.trim().split_once('='))
        .filter(|(_, path)| !path.is_empty())
        .map(|(name, path)| (name.to_string(), path.to_string()))
        .collect();
    policy::sudoers_rules(c, account, &paths)
}

/// What the login account can do, checked right after a successful test login so the user
/// learns it now instead of when the AI's first command fails. Best effort: a server that
/// refuses these probes still counts as a successful login.
/// sudo is probed only when the connection enables it: a sudo attempt by an account outside
/// sudoers is logged on the server as an incident, which nobody asked for otherwise.
fn ssh_capabilities(c: &Value, session: &Session) -> Option<Value> {
    let (code, output) = probe(session, PROBE_IDENTITY, None).ok()?;
    let mut lines = output.lines().map(str::trim);
    let account = lines
        .next()
        .filter(|name| !name.is_empty() && !name.contains(' '))?;
    let groups: Vec<&str> = lines.next()?.split_whitespace().collect();
    if code != 0 {
        return None;
    }
    let reads_logs = groups.iter().any(|group| LOG_READER_GROUPS.contains(group));
    let mut capabilities = json!({"account":account,"groups":groups,"readsSystemLogs":reads_logs});
    if policy::sudo_allowed(c) {
        let password = text(c, "password");
        let state = if matches!(probe(session, PROBE_SUDO_PASSWORDLESS, None), Ok((0, _))) {
            "passwordless"
        } else if password.is_empty() {
            "needs_password"
        } else if matches!(
            probe(session, PROBE_SUDO_PASSWORD, Some(password)),
            Ok((0, _))
        ) {
            "password"
        } else {
            "rejected"
        };
        capabilities["sudo"] = json!(state);
    }
    if let Some(sudoers) = ssh_sudoers(c, session, account) {
        capabilities["sudoers"] = sudoers;
    }
    Some(capabilities)
}
pub fn test(c: &Value, all: &[Value], verify: VerifyHost) -> Result<Value> {
    match text(c, "type") {
        "mysql" | "mariadb" | "postgres" | "sqlserver" | "sqlite" | "clickhouse" => {
            let mut c = c.clone();
            c["readonly"] = json!(true);
            run(&c, all, "SELECT 1", verify)?;
        }
        "mongodb" => {
            run(c, all, r#"{"operation":"ping"}"#, verify)?;
        }
        "elasticsearch" | "opensearch" => {
            run(c, all, r#"{"method":"GET","path":"/"}"#, verify)?;
        }
        "redis" => {
            run(c, all, "PING", verify)?;
        }
        crate::catalog::HTTP_API => {
            // Any HTTP answer proves the address, TLS and route. Whether the credential is
            // accepted depends on which path is asked, so the status is reported, not judged.
            // The path limit is for the AI. This is the administrator checking the address,
            // with a request that reads and nothing else.
            let mut c = c.clone();
            c["httpPaths"] = Value::Null;
            c["readonly"] = json!(true);
            let reply = run(&c, all, r#"{"method":"GET","path":"/"}"#, verify)?;
            let status = reply["status"].as_u64().unwrap_or(0);
            let message = match status {
                401 | 403 => reasons::http_reachable_refused(status),
                _ => reasons::http_reachable(status),
            };
            return Ok(json!({"message":message}));
        }
        "ssh" => {
            let mut endpoint = endpoint(c, all, verify)?;
            let session = ssh(c, endpoint.transport()?, verify)?;
            // Say exactly what was checked, so a pass is not read as "every command works".
            // The only commands run are the fixed identity and sudo probes; none changes anything.
            // What the login can do is returned as data (account, groups, sudo state): the
            // interface words it in the user's language.
            return Ok(match ssh_capabilities(c, &session) {
                Some(capabilities) => {
                    json!({"message":reasons::ssh_login_ok(),"capabilities":capabilities})
                }
                None => json!({"message":reasons::ssh_login_ok()}),
            });
        }
        _ => bail!(reasons::connection_type_invalid()),
    };
    Ok(json!({"message":reasons::connection_ok()}))
}
fn mysql_value(value: mysql::Value) -> Value {
    match value {
        mysql::Value::NULL => Value::Null,
        mysql::Value::Int(n) => json!(n),
        mysql::Value::UInt(n) => json!(n.to_string()),
        mysql::Value::Float(n) => json!(n),
        mysql::Value::Double(n) => json!(n),
        mysql::Value::Bytes(b) => match String::from_utf8(b) {
            Ok(s) => json!(s),
            Err(e) => {
                let b = e.into_bytes();
                json!(if b.len() <= 64 {
                    format!(
                        "0x{}",
                        b.iter().map(|v| format!("{v:02x}")).collect::<String>()
                    )
                } else {
                    format!("<binary, {} bytes>", b.len())
                })
            }
        },
        mysql::Value::Date(y, m, d, h, min, s, us) => {
            json!(if h == 0 && min == 0 && s == 0 && us == 0 {
                format!("{y:04}-{m:02}-{d:02}")
            } else {
                format!(
                    "{y:04}-{m:02}-{d:02} {h:02}:{min:02}:{s:02}{}",
                    if us == 0 {
                        String::new()
                    } else {
                        format!(".{us:06}")
                    }
                )
            })
        }
        mysql::Value::Time(neg, d, h, m, s, us) => json!(format!(
            "{}{hour:02}:{m:02}:{s:02}.{us:06}",
            if neg { "-" } else { "" },
            hour = d * 24 + h as u32
        )),
    }
}
/// Where the MySQL driver connects: host, port and socket path. A tunnel's adapter is a socket
/// path on Unix and a loopback address on Windows (there the driver's "socket" means a named pipe).
#[cfg(unix)]
fn mysql_route(e: &Endpoint) -> Result<(String, u16, Option<String>)> {
    Ok((e.host.clone(), e.port, e.socket.clone()))
}
#[cfg(windows)]
fn mysql_route(e: &Endpoint) -> Result<(String, u16, Option<String>)> {
    Ok(match &e.socket {
        Some(adapter) => {
            let adapter: std::net::SocketAddr = adapter.parse()?;
            (adapter.ip().to_string(), adapter.port(), None)
        }
        None => (e.host.clone(), e.port, None),
    })
}
/// Why MySQL / MariaDB cannot combine TLS with a jump host. Shared by the save-time check and
/// the connector, so a connection saved before the check existed fails the same way.
/// TLS for MySQL / MariaDB: the server's certificate and host name are checked against the
/// system trust store, and a server that does not offer TLS is an error, never a silent
/// fallback to plaintext.
///
/// Refused through a jump host: there the driver talks to a local adapter, which it either
/// leaves unencrypted without saying so (Unix socket) or can only check against the adapter's
/// loopback address (Windows). Neither is the guarantee the switch promises.
fn mysql_tls(c: &Value, e: &Endpoint) -> Result<Option<mysql::SslOpts>> {
    if c["tls"] != true {
        return Ok(None);
    }
    ensure!(
        e.socket.is_none() && e.forwards.is_empty(),
        reasons::mysql_tls_via_jump()
    );
    Ok(Some(mysql::SslOpts::default()))
}
fn mysql_run(c: &Value, e: &Endpoint, sql: &str) -> Result<Value> {
    let tls = mysql_tls(c, e)?;
    let (host, port, socket) = mysql_route(e)?;
    let opts = OptsBuilder::new()
        .ssl_opts(tls)
        // A localhost tunnel must never be replaced by a Unix socket on the gateway machine.
        .prefer_socket(false)
        .ip_or_hostname(Some(host))
        .tcp_port(port)
        .socket(socket)
        .user(Some(text(c, "username")))
        .pass(Some(text(c, "password")))
        .db_name(c["database"].as_str().filter(|s| !s.is_empty()))
        .tcp_connect_timeout(Some(CONNECT_TIMEOUT))
        .read_timeout(Some(command_timeout(c)))
        .write_timeout(Some(command_timeout(c)));
    let mut conn = mysql::Conn::new(opts)?;
    if c["readonly"] == true {
        conn.query_drop("START TRANSACTION READ ONLY")?;
    }
    // The driver's timeout is per read. A server that keeps sending rows never trips it, and
    // rows past the limit are still read to be counted, so a query the AI wrote with its own
    // huge LIMIT held a worker and one of the few AI slots for as long as the rows kept coming.
    let deadline = std::time::Instant::now() + command_timeout(c);
    let mut result = conn.query_iter(sql)?;
    let columns: Vec<String> = result
        .columns()
        .as_ref()
        .iter()
        .map(|col| col.name_str().into_owned())
        .collect();
    let affected = result.affected_rows();
    let insert = result.last_insert_id().unwrap_or(0);
    let info = result.info_str().into_owned();
    let mut rows = Vec::new();
    let mut count = 0;
    let mut bytes = 0usize;
    for row in result.by_ref() {
        let row = row?;
        ensure!(
            std::time::Instant::now() <= deadline,
            reasons::query_timed_out()
        );
        count += 1;
        if rows.len() < row_limit(c) {
            let mut item = serde_json::Map::new();
            for (i, name) in columns.iter().enumerate() {
                item.insert(
                    name.clone(),
                    mysql_value(row.as_ref(i).cloned().unwrap_or(mysql::Value::NULL)),
                );
            }
            bytes += serde_json::to_vec(&item)?.len();
            ensure!(bytes <= MAX_RESPONSE_BYTES, reasons::result_too_large());
            rows.push(Value::Object(item));
        }
    }
    drop(result);
    if c["readonly"] == true {
        conn.query_drop("ROLLBACK")?;
    }
    if columns.is_empty() {
        Ok(json!({"affectedRows":affected,"insertId":insert,"info":info,"rowCount":affected}))
    } else {
        Ok(json!({"columns":columns,"rows":rows,"rowCount":count,"truncated":count>row_limit(c)}))
    }
}
/// Validates the password and caches sudo's credential for this shell; runs no command.
/// A wrong password ends the whole request here, before anything else executes.
const SUDO_PRIME: &str = "sudo -S -p '' -v || exit 1";
/// From here on nothing in this shell can read what was written to the channel's stdin.
const SUDO_DROP_STDIN: &str = "exec </dev/null";
/// Keeps the shell alive until the command finishes. Shells (bash 5, zsh, dash) replace
/// themselves with the last command of a `-c` string instead of forking it. sudo keys its
/// credential cache on the parent process when there is no terminal, so a `sudo` run that way
/// has a different parent from the `sudo -v` that primed the cache and asks for the password
/// again ("sudo: a password is required"). A trailing `exit` makes the command not the last one;
/// the newline (rather than `;`) survives a script that ends in a comment or `&`.
const SUDO_KEEP_SHELL: &str = "\nexit $?";
/// Writes the login password as the single line `sudo -S` reads, then closes stdin.
fn send_password(channel: &mut ssh2::Channel, password: &str) -> Result<()> {
    channel.write_all(password.as_bytes())?;
    channel.write_all(b"\n")?;
    channel.flush()?;
    channel.send_eof()?;
    Ok(())
}
fn ssh_run(c: &Value, e: &mut Endpoint, command: &str, verify: VerifyHost) -> Result<Value> {
    let session = ssh(c, e.transport()?, verify)?;
    let mut channel = session.channel_session()?;
    let password = text(c, "password");
    match policy::sudo_plan(c, command)? {
        policy::SudoPlan::Plain => channel.exec(command)?,
        // Legacy service whitelist. The login password is forwarded only to an argv that policy
        // rebuilt from validated words, never to the caller's text. The argv stays exactly
        // `systemctl <verb> <unit>` so precise sudoers entries still match.
        policy::SudoPlan::Systemctl(argv) => {
            ensure!(!password.is_empty(), reasons::sudo_password_missing());
            crate::log(
                "ssh_sudo_forwarded",
                &format!("connection={} argv={}", text(c, "name"), argv.join(" ")),
            );
            channel.exec(&format!("sudo -S -p '' -- {}", argv.join(" ")))?;
            send_password(&mut channel, password)?;
        }
        // Mode-following sudo. The password must never reach the command itself: `cat` or
        // `grep` reading stdin would print it back to the AI. So sudo is primed in a first
        // step that only validates (`sudo -v` reads the password and runs nothing), then the
        // shell's stdin is pointed at /dev/null before the real command starts. That also
        // drops the password line when the server needed none and `sudo -v` never read it.
        policy::SudoPlan::Elevated(script) if !password.is_empty() => {
            crate::log(
                "ssh_sudo_primed",
                &format!("connection={} mode=password", text(c, "name")),
            );
            channel.exec(&format!(
                "{SUDO_PRIME}; {SUDO_DROP_STDIN}; {script}{SUDO_KEEP_SHELL}"
            ))?;
            send_password(&mut channel, password)?;
        }
        // No saved password: only passwordless sudo can work. Nothing is sent, and stdin is
        // still closed off so a prompt can never wait on input.
        policy::SudoPlan::Elevated(script) => {
            crate::log(
                "ssh_sudo_primed",
                &format!("connection={} mode=passwordless", text(c, "name")),
            );
            channel.exec(&format!("{SUDO_DROP_STDIN}; {script}{SUDO_KEEP_SHELL}"))?;
        }
    }
    session.set_blocking(false);
    let start = Instant::now();
    let timeout = command_timeout(c);
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut truncated = false;
    let mut buf = [0; 16384];
    loop {
        ensure!(
            start.elapsed() < timeout,
            reasons::command_timed_out(timeout.as_secs())
        );
        let mut progress = false;
        let mut error_stream = channel.stderr();
        for (reader, out) in [
            (&mut channel as &mut dyn Read, &mut stdout),
            (&mut error_stream as &mut dyn Read, &mut stderr),
        ] {
            match reader.read(&mut buf) {
                Ok(n) => {
                    progress |= n > 0;
                    let keep = n.min(MAX_OUTPUT.saturating_sub(out.len()));
                    out.extend_from_slice(&buf[..keep]);
                    truncated |= keep < n;
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(e) => return Err(e.into()),
            }
        }
        if channel.eof() && !progress {
            break;
        }
        if !progress {
            thread::sleep(Duration::from_millis(5));
        }
    }
    session.set_blocking(true);
    session.set_timeout(CONNECT_TIMEOUT.as_millis() as u32);
    channel.wait_close()?;
    Ok(
        json!({"stdout":String::from_utf8_lossy(&stdout),"stderr":String::from_utf8_lossy(&stderr),"code":channel.exit_status()?,"truncated":truncated}),
    )
}
/// A Redis connection's byte stream: as dialled, or wrapped in TLS.
enum RedisStream {
    Plain(Transport),
    Tls(Box<native_tls::TlsStream<Transport>>),
}
impl Read for RedisStream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(s) => s.read(buf),
            Self::Tls(s) => s.read(buf),
        }
    }
}
impl Write for RedisStream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(s) => s.write(buf),
            Self::Tls(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Plain(s) => s.flush(),
            Self::Tls(s) => s.flush(),
        }
    }
}
/// Wraps the stream in TLS before anything is sent, so AUTH never travels in the clear.
/// The certificate is checked against `host` (the name the administrator typed), which also
/// holds through a jump host: the tunnel only carries bytes, the handshake is end to end.
/// `connector` is a parameter so tests can trust their own certificate; production passes the
/// system trust store and nothing else.
fn redis_tls(
    stream: Transport,
    host: &str,
    connector: &native_tls::TlsConnector,
) -> Result<RedisStream> {
    let secured = connector
        .connect(host, stream)
        .map_err(|e| reasons::redis_tls_failed(&e))?;
    Ok(RedisStream::Tls(Box::new(secured)))
}
struct Redis {
    stream: BufReader<RedisStream>,
    consumed: usize,
}
impl Redis {
    fn send(&mut self, args: &[String]) -> Result<Value> {
        let mut bytes = format!("*{}\r\n", args.len()).into_bytes();
        for arg in args {
            bytes.extend(format!("${}\r\n", arg.len()).bytes());
            bytes.extend(arg.as_bytes());
            bytes.extend(b"\r\n");
        }
        self.stream.get_mut().write_all(&bytes)?;
        self.consumed = 0;
        self.reply(0)
    }
    fn reply(&mut self, depth: usize) -> Result<Value> {
        ensure!(depth < 32, reasons::redis_reply_too_deep());
        let mut line = Vec::new();
        self.stream
            .by_ref()
            .take(MAX_REDIS_REPLY as u64)
            .read_until(b'\n', &mut line)?;
        self.consumed += line.len();
        ensure!(
            self.consumed <= MAX_REDIS_REPLY,
            reasons::redis_reply_too_large()
        );
        ensure!(
            line.ends_with(b"\r\n") && line.len() >= 3,
            reasons::redis_disconnected()
        );
        let s = String::from_utf8_lossy(&line[1..line.len() - 2]);
        match line[0] {
            b'+' => Ok(json!(s)),
            b'-' => bail!("{}", s),
            b':' => Ok(json!(s.parse::<i64>()?)),
            b'$' => {
                let n = s.parse::<i64>()?;
                if n < 0 {
                    return Ok(Value::Null);
                }
                ensure!(
                    n as usize <= MAX_REDIS_REPLY - self.consumed,
                    reasons::redis_reply_too_large()
                );
                let mut b = vec![0; n as usize + 2];
                self.stream.read_exact(&mut b)?;
                ensure!(b.ends_with(b"\r\n"), reasons::redis_reply_malformed());
                self.consumed += b.len();
                Ok(json!(String::from_utf8_lossy(&b[..n as usize])))
            }
            b'*' => {
                let n = s.parse::<i64>()?;
                if n < 0 {
                    return Ok(Value::Null);
                }
                ensure!(
                    n <= MAX_REDIS_REPLY as i64,
                    reasons::redis_array_too_large()
                );
                let mut a = Vec::new();
                for _ in 0..n {
                    a.push(self.reply(depth + 1)?);
                }
                Ok(Value::Array(a))
            }
            _ => bail!(reasons::redis_reply_malformed()),
        }
    }
}
fn cut(v: Value, truncated: &mut bool, limit: usize) -> Value {
    match v {
        Value::String(s) if s.chars().count() > MAX_OUTPUT => {
            *truncated = true;
            json!(s.chars().take(MAX_OUTPUT).collect::<String>())
        }
        Value::Array(a) => {
            *truncated |= a.len() > limit;
            Value::Array(
                a.into_iter()
                    .take(limit)
                    .map(|v| cut(v, truncated, limit))
                    .collect(),
            )
        }
        _ => v,
    }
}
const REDIS_AUTH_REDACTED: &str = "******";
fn redis_run(c: &Value, e: &mut Endpoint, command: &str) -> Result<Value> {
    let transport = e.transport()?;
    let stream = if c["tls"] == true {
        redis_tls(
            transport,
            text(c, "host").trim(),
            &native_tls::TlsConnector::new()?,
        )?
    } else {
        RedisStream::Plain(transport)
    };
    let mut session = Redis {
        stream: BufReader::new(stream),
        consumed: 0,
    };
    if !text(c, "password").is_empty() {
        let mut auth = vec!["AUTH".into()];
        if !text(c, "username").is_empty() {
            auth.push(text(c, "username").into());
        }
        auth.push(text(c, "password").into());
        // The reply to AUTH is written by the other end, and some ends quote what they were
        // sent: a proxy or a server with AUTH renamed answers "unknown command 'AUTH', with
        // args beginning with: '<password>'". The message goes to the audit and to the AI.
        session.send(&auth).map_err(|e| {
            anyhow::anyhow!(
                "{}",
                e.to_string()
                    .replace(text(c, "password"), REDIS_AUTH_REDACTED)
            )
        })?;
    }
    let db = c["database"]
        .as_u64()
        .or_else(|| c["database"].as_str().and_then(|s| s.parse().ok()))
        .unwrap_or(0);
    if db > 0 {
        session.send(&["SELECT".into(), db.to_string()])?;
    }
    let args = policy::tokenize(command)?;
    let mut writable = c.clone();
    writable["readonly"] = json!(false);
    policy::check(&writable, command)?;
    let value = session.send(&args)?;
    let count = match &value {
        Value::Array(a) => a.len(),
        Value::Null => 0,
        _ => 1,
    };
    let mut truncated = false;
    let result = cut(value, &mut truncated, row_limit(c));
    Ok(json!({"result":result,"rowCount":count,"truncated":truncated}))
}

#[cfg(test)]
mod failure_message_tests {
    use super::*;
    /// The sentence the AI reads for a failure that arrived as this text.
    fn failure_message(c: &Value, all: &[Value], detail: &str) -> String {
        failure(c, all, &anyhow::anyhow!("{detail}")).0.message
    }
    fn failure_code(c: &Value, all: &[Value], detail: &str) -> &'static str {
        failure(c, all, &anyhow::anyhow!("{detail}")).0.code
    }
    fn conn(host: &str, via: Option<&str>) -> Value {
        json!({"id":"c","type":"mysql","host":host,"via":via})
    }
    #[test]
    fn private_target_timeout_names_vpn() {
        let m = failure_message(
            &conn("10.0.1.20", None),
            &[],
            "Connecting to 10.0.1.20:3306 failed: Operation timed out (os error 60)",
        );
        assert!(m.starts_with("Connecting to 10.0.1.20:3306 failed"), "{m}");
        assert!(
            m.contains("10.0.1.20 is a private address, so check that the VPN is connected"),
            "{m}"
        );
        // the mysql crate words its connect timeout differently from std
        let mysql = failure_message(
            &conn("10.0.1.20", None),
            &[],
            "DriverError { Could not connect: connection timeout }",
        );
        assert!(mysql.contains("check that the VPN is connected"), "{mysql}");
        assert_eq!(
            failure_code(
                &conn("10.0.1.20", None),
                &[],
                "DriverError { Could not connect: connection timeout }"
            ),
            "private_unreachable"
        );
    }
    #[test]
    fn refused_and_public_targets_keep_driver_text() {
        let refused = "Connecting to 10.0.1.20:3306 failed: Connection refused (os error 61)";
        assert_eq!(
            failure_message(&conn("10.0.1.20", None), &[], refused),
            refused
        );
        let public = "connection timed out";
        assert_eq!(failure_message(&conn("8.8.8.8", None), &[], public), public);
        assert_eq!(
            failure_message(&conn("db.example.com", None), &[], public),
            public
        );
        let query_timeout = "canceling statement due to statement timeout";
        assert_eq!(
            failure_message(&conn("10.0.1.20", None), &[], query_timeout),
            query_timeout
        );
    }
    #[test]
    fn intranet_names_and_vpn_ranges_count() {
        for host in [
            "db01",
            "db.corp",
            "cache.internal",
            "100.64.3.9",
            "192.168.1.5",
            "172.20.0.2",
            "fd12::1",
            "[fd12::1]",
        ] {
            assert!(
                failure_message(&conn(host, None), &[], "No route to host").contains("VPN"),
                "{host}"
            );
        }
        assert!(
            !failure_message(&conn("127.0.0.1", None), &[], "No route to host").contains("VPN")
        );
    }
    #[test]
    fn unresolved_name_gets_dns_hint_but_ip_does_not() {
        let dns =
            "failed to lookup address information: nodename nor servname provided, or not known";
        let m = failure_message(&conn("db.example.com", None), &[], dns);
        assert!(
            m.contains("the name db.example.com could not be resolved")
                && m.contains("enter an IP address"),
            "{m}"
        );
        assert_eq!(
            failure_code(&conn("db.example.com", None), &[], dns),
            "name_unresolved"
        );
        assert_eq!(failure_message(&conn("10.0.0.1", None), &[], dns), dns);
    }
    #[test]
    fn jump_chain_blames_first_hop() {
        let jump = json!({"id":"j","type":"ssh","host":"10.0.0.2"});
        let target = json!({"id":"t","type":"mysql","host":"db.example.com","via":"j"});
        let m = failure_message(
            &target,
            &[jump.clone(), target.clone()],
            "Connecting to the jump host \"bastion\" failed: connection timed out",
        );
        assert!(m.contains("10.0.0.2 is a private address"), "{m}");
    }
    #[test]
    fn sqlite_is_never_a_network_problem() {
        let e = "unable to open database file: timed out";
        assert_eq!(
            failure_message(&json!({"type":"sqlite","host":""}), &[], e),
            e
        );
    }
}

/// Only simple direct grep calls have an unambiguous exit-1 meaning; shell expressions stay errors.
/// Audit outcome for a remote command that ran and returned a non-zero exit code.
pub const EXIT_NONZERO_OUTCOME: &str = "exit_nonzero";
pub fn grep_no_match(command: &str, result: &Value) -> bool {
    const NO_MATCH_EXIT: i64 = 1;
    if result["code"].as_i64() != Some(NO_MATCH_EXIT)
        || result["stderr"]
            .as_str()
            .is_none_or(|s| !s.trim().is_empty())
        || command.contains('#')
    {
        return false;
    }
    // One stage under the restricted reading means no pipe, sequence, redirection or expansion;
    // a quoted pattern full of punctuation is still a plain grep.
    policy::restricted_stages(command).is_ok_and(|stages| {
        stages.len() == 1
            && policy::shell_words(&stages[0].text).is_ok_and(|args| {
                args.first().is_some_and(|name| {
                    matches!(name.as_str(), "grep" | "/bin/grep" | "/usr/bin/grep")
                })
            })
    })
}

#[cfg(test)]
mod grep_outcome_tests {
    use super::*;
    #[test]
    fn no_match_is_not_a_general_nonzero_exit_exception() {
        let no_match = json!({"code":1,"stderr":"","stdout":"0\n"});
        for command in [
            "grep -c ERROR /tmp/info.log",
            "/usr/bin/grep -n 'two words' file",
            // A quoted pattern full of punctuation is still one plain grep.
            r#"grep -E "app-(cron|manager)\b|^\s*$" file"#,
            "grep -c 'a;b && c' file",
        ] {
            assert!(grep_no_match(command, &no_match));
        }
        for command in [
            "false",
            "grep x file; false",
            "grep x file | cat",
            "grep x file && grep y file",
            "grep x file # note",
            "grep $(cmd) file",
            "grep x file\nfalse",
            "sh -c 'grep x file'",
            "/tmp/grep x file",
            "grep 'broken",
        ] {
            assert!(!grep_no_match(command, &no_match));
        }
        assert!(!grep_no_match(
            "grep x file",
            &json!({"code":2,"stderr":"missing file"})
        ));
        assert!(!grep_no_match(
            "grep x file",
            &json!({"code":1,"stderr":"warning"})
        ));
    }
}

#[cfg(test)]
mod redis_tls_tests {
    use super::*;
    use openssl::{
        asn1::Asn1Time,
        hash::MessageDigest,
        pkey::PKey,
        rsa::Rsa,
        x509::{
            X509, X509NameBuilder,
            extension::{BasicConstraints, ExtendedKeyUsage, SubjectAlternativeName},
        },
    };
    use std::net::TcpListener;

    const CERT_HOST: &str = "localhost";
    const RSA_BITS: u32 = 2048;
    // Short enough for every platform's limit on how long a server certificate may live.
    const CERT_DAYS: u32 = 30;

    /// A throwaway self-signed server certificate for `localhost`, as PEM (certificate, key).
    fn certificate() -> (Vec<u8>, Vec<u8>) {
        let key = PKey::from_rsa(Rsa::generate(RSA_BITS).unwrap()).unwrap();
        let mut name = X509NameBuilder::new().unwrap();
        name.append_entry_by_text("CN", CERT_HOST).unwrap();
        let name = name.build();
        let mut builder = X509::builder().unwrap();
        builder.set_version(2).unwrap();
        builder.set_subject_name(&name).unwrap();
        builder.set_issuer_name(&name).unwrap();
        builder.set_pubkey(&key).unwrap();
        builder
            .set_not_before(&Asn1Time::days_from_now(0).unwrap())
            .unwrap();
        builder
            .set_not_after(&Asn1Time::days_from_now(CERT_DAYS).unwrap())
            .unwrap();
        let serial = openssl::bn::BigNum::from_u32(1)
            .unwrap()
            .to_asn1_integer()
            .unwrap();
        builder.set_serial_number(&serial).unwrap();
        builder
            .append_extension(BasicConstraints::new().critical().ca().build().unwrap())
            .unwrap();
        builder
            .append_extension(ExtendedKeyUsage::new().server_auth().build().unwrap())
            .unwrap();
        let san = SubjectAlternativeName::new()
            .dns(CERT_HOST)
            .build(&builder.x509v3_context(None, None))
            .unwrap();
        builder.append_extension(san).unwrap();
        builder.sign(&key, MessageDigest::sha256()).unwrap();
        (
            builder.build().to_pem().unwrap(),
            key.private_key_to_pem_pkcs8().unwrap(),
        )
    }

    /// A one-connection Redis that only speaks TLS. Returns its port and, once the connection
    /// ends, what arrived: the decrypted bytes on success, or the raw bytes a client sent in
    /// place of a handshake.
    fn tls_redis(cert: &[u8], key: &[u8]) -> (u16, thread::JoinHandle<Vec<u8>>) {
        let acceptor =
            native_tls::TlsAcceptor::new(native_tls::Identity::from_pkcs8(cert, key).unwrap())
                .unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (socket, _) = listener.accept().unwrap();
            let mut seen = Vec::new();
            match acceptor.accept(socket) {
                Ok(mut stream) => {
                    let mut buf = [0u8; 256];
                    while let Ok(n) = stream.read(&mut buf) {
                        if n == 0 {
                            break;
                        }
                        seen.extend(&buf[..n]);
                        if stream.write_all(b"+OK\r\n").is_err() {
                            break;
                        }
                    }
                }
                Err(_) => seen.extend(b"handshake refused"),
            }
            seen
        });
        (port, server)
    }

    fn trusting(cert: &[u8]) -> native_tls::TlsConnector {
        native_tls::TlsConnector::builder()
            .add_root_certificate(native_tls::Certificate::from_pem(cert).unwrap())
            .build()
            .unwrap()
    }

    fn dial(port: u16) -> Transport {
        Transport::Tcp(tcp("127.0.0.1", port, Duration::from_secs(5)).unwrap())
    }

    #[test]
    fn commands_travel_inside_tls_when_the_certificate_is_trusted() {
        let (cert, key) = certificate();
        let (port, server) = tls_redis(&cert, &key);
        let stream = redis_tls(dial(port), CERT_HOST, &trusting(&cert)).unwrap();
        let mut session = Redis {
            stream: BufReader::new(stream),
            consumed: 0,
        };
        let reply = session
            .send(&["AUTH".into(), "redis-secret".into()])
            .unwrap();
        assert_eq!(reply, json!("OK"));
        drop(session);
        // The server only saw the command after decrypting it.
        let seen = server.join().unwrap();
        assert!(String::from_utf8_lossy(&seen).contains("redis-secret"));
    }

    #[test]
    fn an_untrusted_certificate_or_a_wrong_name_stops_before_any_command() {
        let (cert, key) = certificate();
        // The system trust store does not know this certificate.
        let (port, server) = tls_redis(&cert, &key);
        let system = native_tls::TlsConnector::new().unwrap();
        let refused = redis_tls(dial(port), CERT_HOST, &system).err().unwrap();
        assert!(
            reasons::of(&refused).is_some_and(|r| r.code == "redis_tls_failed"),
            "{refused}"
        );
        assert!(!String::from_utf8_lossy(&server.join().unwrap()).contains("AUTH"));
        // Trusted certificate, but issued for another name than the one being connected to.
        let (port, server) = tls_redis(&cert, &key);
        assert!(redis_tls(dial(port), "other.example", &trusting(&cert)).is_err());
        assert!(!String::from_utf8_lossy(&server.join().unwrap()).contains("AUTH"));
    }

    /// A plaintext Redis must not be talked to in the clear when TLS was asked for.
    #[test]
    fn a_server_without_tls_never_receives_the_password() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut seen = vec![0u8; 512];
            let n = socket.read(&mut seen).unwrap_or(0);
            seen.truncate(n);
            // Answer the way a plaintext Redis answers bytes it cannot parse.
            let _ = socket.write_all(b"-ERR unknown command\r\n");
            seen
        });
        let system = native_tls::TlsConnector::new().unwrap();
        assert!(redis_tls(dial(port), CERT_HOST, &system).is_err());
        let seen = server.join().unwrap();
        assert!(!String::from_utf8_lossy(&seen).contains("AUTH"));
    }

    #[test]
    fn mysql_tls_is_refused_through_a_jump_host_and_is_off_by_default() {
        let endpoint = |socket: Option<&str>| Endpoint {
            host: "db.example".into(),
            port: 3306,
            timeout: Duration::from_secs(1),
            stream: None,
            socket: socket.map(str::to_string),
            forwards: Vec::new(),
        };
        assert!(mysql_tls(&json!({}), &endpoint(None)).unwrap().is_none());
        assert!(
            mysql_tls(&json!({"tls":true}), &endpoint(None))
                .unwrap()
                .is_some()
        );
        // Without TLS the tunnel is used as before.
        assert!(
            mysql_tls(&json!({"tls":false}), &endpoint(Some("/tmp/adapter")))
                .unwrap()
                .is_none()
        );
        let refused = mysql_tls(&json!({"tls":true}), &endpoint(Some("/tmp/adapter")))
            .err()
            .unwrap();
        assert_eq!(
            reasons::of(&refused).map(|r| r.code),
            Some("mysql_tls_via_jump")
        );
    }
}

#[cfg(test)]
mod redis_auth_tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;

    /// What the other end writes back after AUTH goes into the audit and to the AI as it is.
    /// A proxy that does not know the command quotes its arguments.
    #[test]
    fn an_auth_error_that_quotes_the_password_is_not_passed_on() {
        const PASSWORD: &str = "redis-fixture-secret";
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut received = [0u8; 256];
            let _ = stream.read(&mut received);
            let _ = write!(
                stream,
                "-ERR unknown command 'AUTH', with args beginning with: '{PASSWORD}'\r\n"
            );
        });
        let mut endpoint = Endpoint {
            host: "127.0.0.1".into(),
            port,
            timeout: Duration::from_secs(2),
            stream: None,
            socket: None,
            forwards: Vec::new(),
        };
        let connection = json!({"type":"redis","password":PASSWORD});
        let message = redis_run(&connection, &mut endpoint, "PING")
            .unwrap_err()
            .to_string();
        server.join().unwrap();
        assert!(message.contains("unknown command 'AUTH'"), "{message}");
        assert!(!message.contains(PASSWORD), "{message}");
        assert!(message.contains(REDIS_AUTH_REDACTED), "{message}");
    }
}
