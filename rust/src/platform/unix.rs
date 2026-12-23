//! macOS 与 Linux：权限位、flock、Unix 套接字。这里的行为就是适配 Windows 之前的原有行为。
use std::{
    fs::{self, File, OpenOptions},
    io,
    os::{
        fd::AsRawFd,
        unix::{
            fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
            net::{UnixListener, UnixStream},
        },
    },
    path::{Path, PathBuf},
};

pub const HOME_VAR: &str = "HOME";
const PRIVATE_DIR_MODE: u32 = 0o700;
/// 测试也用它核对写出的配置文件权限。
pub const PRIVATE_FILE_MODE: u32 = 0o600;

/// 进程内隧道两端用的流：套接字对没有可供其他进程连接的地址。
pub type PrivateStream = UnixStream;

pub fn private_dir(dir: &Path) -> io::Result<()> {
    fs::set_permissions(dir, fs::Permissions::from_mode(PRIVATE_DIR_MODE))
}
pub fn private_file(options: &mut OpenOptions) -> &mut OpenOptions {
    options.mode(PRIVATE_FILE_MODE)
}
/// 进程退出即释放；拿不到说明同一数据目录已有网关在写。
pub fn try_lock(file: &File) -> bool {
    unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) == 0 }
}
/// 重命名之后同步目录，断电时新文件名才不会丢。
pub fn sync_dir(dir: &Path) -> io::Result<()> {
    File::open(dir)?.sync_all()
}
/// 输入主密码时关闭终端回显；标准输入不是终端（脚本、测试）时 stty 失败，照常读取。
pub fn set_echo(on: bool) {
    let _ = std::process::Command::new("/bin/stty")
        .arg(if on { "echo" } else { "-echo" })
        .status();
}
pub fn stream_pair() -> io::Result<(PrivateStream, PrivateStream)> {
    UnixStream::pair()
}
/// The MySQL crate needs a socket path. OS peer credentials restrict that adapter to this process,
/// including against other processes running under the same user (directory permissions alone cannot).
fn own_process(stream: &UnixStream) -> bool {
    #[cfg(target_os = "macos")]
    {
        let mut pid: libc::pid_t = 0;
        let mut length = std::mem::size_of_val(&pid) as libc::socklen_t;
        unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                libc::SOL_LOCAL,
                libc::LOCAL_PEERPID,
                (&mut pid as *mut libc::pid_t).cast(),
                &mut length,
            ) == 0
                && pid == libc::getpid()
        }
    }
    #[cfg(target_os = "linux")]
    {
        let mut credentials: libc::ucred = unsafe { std::mem::zeroed() };
        let mut length = std::mem::size_of_val(&credentials) as libc::socklen_t;
        unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                (&mut credentials as *mut libc::ucred).cast(),
                &mut length,
            ) == 0
                && credentials.pid == libc::getpid()
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = stream;
        false
    }
}
/// 只认连接地址的驱动（MySQL、HTTP）经这个本地入口进隧道；只接受本进程发起的连接。
pub struct Adapter {
    listener: UnixListener,
    directory: PathBuf,
    address: String,
}
impl Adapter {
    pub fn open() -> io::Result<Self> {
        // A short path also stays below macOS's Unix socket pathname limit.
        let directory = PathBuf::from(format!("/tmp/wdn-{}", uuid::Uuid::new_v4().simple()));
        fs::DirBuilder::new()
            .mode(PRIVATE_DIR_MODE)
            .create(&directory)?;
        let socket = directory.join("mysql.sock");
        let prepared = UnixListener::bind(&socket).and_then(|listener| {
            fs::set_permissions(&socket, fs::Permissions::from_mode(PRIVATE_FILE_MODE))?;
            listener.set_nonblocking(true)?;
            Ok(listener)
        });
        match prepared {
            Ok(listener) => Ok(Self {
                listener,
                address: socket.to_string_lossy().into_owned(),
                directory,
            }),
            Err(e) => {
                let _ = fs::remove_dir_all(&directory);
                Err(e)
            }
        }
    }
    /// 交给驱动的连接地址：这里是套接字路径。
    pub fn address(&self) -> &str {
        &self.address
    }
    /// 不阻塞。`Ok(None)` 表示还没有连接，或来的是别的进程（已拒绝并记录）。
    pub fn accept(&self) -> io::Result<Option<PrivateStream>> {
        match self.listener.accept() {
            Ok((stream, _)) if own_process(&stream) => Ok(Some(stream)),
            Ok(_) => {
                crate::log("tunnel_peer_rejected", "foreign process");
                Ok(None)
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(None),
            Err(e) => Err(e),
        }
    }
}
impl Drop for Adapter {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}

#[cfg(test)]
mod private_tunnel_tests {
    use super::*;
    use std::{
        io::Read,
        time::{Duration, Instant},
    };
    const HELPER_SOCKET: &str = "WARDEN_TEST_PEER_SOCKET";
    #[test]
    fn foreign_peer_helper() {
        let Some(path) = std::env::var_os(HELPER_SOCKET) else {
            return;
        };
        let mut stream = UnixStream::connect(path).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let _ = stream.read(&mut [0]);
    }
    #[test]
    fn mysql_adapter_rejects_other_process_even_with_same_uid() {
        let adapter = Adapter::open().unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "platform::unix::private_tunnel_tests::foreign_peer_helper",
            ])
            .env(HELPER_SOCKET, adapter.address())
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let started = Instant::now();
        let foreign = loop {
            if let Ok((s, _)) = adapter.listener.accept() {
                break Some(s);
            }
            if started.elapsed() > Duration::from_secs(5) {
                break None;
            }
            std::thread::sleep(Duration::from_millis(2));
        };
        let rejected = foreign.as_ref().is_some_and(|s| !own_process(s));
        drop(foreign);
        let _ = child.kill();
        let _ = child.wait();
        let local = UnixStream::connect(adapter.address()).unwrap();
        let accepted = adapter.accept().unwrap();
        assert!(accepted.is_some(), "own process was not accepted");
        drop((local, accepted));
        assert!(rejected, "foreign process was not rejected");
    }
}
