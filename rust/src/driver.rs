//! Common driver limits and socket abstraction. Independent of dispatch.
use crate::{platform::PrivateStream, reasons};
use anyhow::{Result, ensure};
use serde_json::Value;
use std::{
    io::{Read, Write},
    net::TcpStream,
    time::Duration,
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
/// 单次结果的字节上限：行数限制挡不住少量超大字段，所有结构化连接器共用这一条。
pub(crate) const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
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
