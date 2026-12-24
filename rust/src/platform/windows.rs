//! Windows：没有权限位、flock 和 Unix 套接字，这里给出各自的等价物，并写明保证有什么不同。
use std::{
    ffi::OsStr,
    fs::{File, OpenOptions},
    io,
    net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    os::windows::{
        ffi::OsStrExt,
        io::{FromRawSocket, RawSocket},
    },
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, ERROR_INSUFFICIENT_BUFFER, ERROR_INVALID_ACL, ERROR_SUCCESS, HANDLE, LocalFree,
    },
    NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_CONNECTIONS,
    },
    Networking::WinSock::{
        AF_INET, IN_ADDR, IN_ADDR_0, INVALID_SOCKET, IPPROTO_TCP, SO_EXCLUSIVEADDRUSE, SOCK_STREAM,
        SOCKADDR, SOCKADDR_IN, SOCKET_ERROR, SOL_SOCKET, WSA_FLAG_NO_HANDLE_INHERIT,
        WSA_FLAG_OVERLAPPED, WSADATA, WSAGetLastError, WSASocketW, WSAStartup, bind, listen,
        setsockopt,
    },
    Security::{
        ACL,
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SDDL_REVISION_1, SE_FILE_OBJECT, SetNamedSecurityInfoW,
        },
        DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, GetTokenInformation,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, TOKEN_QUERY, TOKEN_USER,
        TokenUser,
    },
    System::{
        Console::{
            ENABLE_ECHO_INPUT, GetConsoleMode, GetStdHandle, STD_INPUT_HANDLE, SetConsoleMode,
        },
        Threading::{GetCurrentProcess, GetCurrentProcessId, OpenProcessToken},
    },
};

pub const HOME_VAR: &str = "USERPROFILE";
/// TOKEN_USER 后面紧跟 SID 本体；SID 最长 68 字节，256 字节足够，按 8 字节对齐。
const TOKEN_USER_WORDS: usize = 32;

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain(std::iter::once(0)).collect()
}
/// 当前用户 SID 的字符串形式，用来写只含本人的访问控制列表。
fn current_user_sid() -> io::Result<String> {
    unsafe {
        let mut token: HANDLE = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut buffer = [0u64; TOKEN_USER_WORDS];
        let mut needed = 0u32;
        let read = GetTokenInformation(
            token,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            std::mem::size_of_val(&buffer) as u32,
            &mut needed,
        );
        let error = io::Error::last_os_error();
        CloseHandle(token);
        if read == 0 {
            return Err(error);
        }
        let user = &*(buffer.as_ptr() as *const TOKEN_USER);
        let mut text: *mut u16 = null_mut();
        if ConvertSidToStringSidW(user.User.Sid, &mut text) == 0 {
            return Err(io::Error::last_os_error());
        }
        let length = (0..).take_while(|&i| *text.add(i) != 0).count();
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
        LocalFree(text.cast());
        Ok(sid)
    }
}
/// 相当于 0700：换成受保护的访问控制列表，只给当前用户完全控制，不再继承上级目录的授权。
/// 目录里的文件继承这一条，所以数据目录放在别人可读的位置（如 D 盘根下）也只有本人能读。
/// 和 Unix 一样拦不住管理员：管理员可以取得所有权。
pub fn private_dir(dir: &Path) -> io::Result<()> {
    let sddl = wide(OsStr::new(&format!(
        "D:P(A;OICI;FA;;;{})",
        current_user_sid()?
    )));
    let path = wide(dir.as_os_str());
    unsafe {
        let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let (mut present, mut defaulted) = (0, 0);
        let mut dacl: *mut ACL = null_mut();
        let status =
            if GetSecurityDescriptorDacl(descriptor, &mut present, &mut dacl, &mut defaulted) != 0
                && present != 0
            {
                SetNamedSecurityInfoW(
                    path.as_ptr(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    dacl,
                    null(),
                )
            } else {
                ERROR_INVALID_ACL
            };
        LocalFree(descriptor);
        if status == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(io::Error::from_raw_os_error(status as i32))
        }
    }
}
/// Windows 没有创建时的权限位：文件的访问控制继承自所在目录。
/// 数据目录由 `private_dir` 收紧；AI 工具的配置在用户目录下，默认只有本人可读。
pub fn private_file(options: &mut OpenOptions) -> &mut OpenOptions {
    options
}
/// 进程退出即释放；拿不到说明同一数据目录已有网关在写。
pub fn try_lock(file: &File) -> bool {
    file.try_lock().is_ok()
}
/// Windows 不能把目录当文件打开来同步；文件内容已同步，重命名由 NTFS 日志保证。
pub fn sync_dir(_dir: &Path) -> io::Result<()> {
    Ok(())
}
/// 输入主密码时关闭控制台回显；标准输入不是控制台（管道、脚本、mintty）时不改，照常读取。
pub fn set_echo(on: bool) {
    unsafe {
        let input = GetStdHandle(STD_INPUT_HANDLE);
        let mut mode = 0;
        if GetConsoleMode(input, &mut mode) != 0 {
            let mode = if on {
                mode | ENABLE_ECHO_INPUT
            } else {
                mode & !ENABLE_ECHO_INPUT
            };
            SetConsoleMode(input, mode);
        }
    }
}
/// 进程内隧道两端用的流。Windows 上没有可用的套接字对，用一条只在本进程内的回环 TCP 连接代替。
pub type PrivateStream = TcpStream;
const LOOPBACK: Ipv4Addr = Ipv4Addr::LOCALHOST;
const WINSOCK_VERSION: u16 = 0x0202;
/// 自连时自己的连接已经在队列里；排在前面的只可能是别的进程抢先连上的，拒绝这么多次还轮不到就放弃。
const PAIR_ACCEPT_ATTEMPTS: usize = 64;
const LISTEN_BACKLOG: i32 = PAIR_ACCEPT_ATTEMPTS as i32;

fn socket_error() -> io::Error {
    io::Error::from_raw_os_error(unsafe { WSAGetLastError() })
}
/// 只绑回环地址的随机端口，并且独占：默认绑定的端口可以被同一用户的其他进程用 SO_REUSEADDR
/// 再绑一次、截走发往这里的连接，而驱动一连上就会发送凭据。
fn exclusive_listener() -> io::Result<TcpListener> {
    static WINSOCK: std::sync::Once = std::sync::Once::new();
    // 标准库在自己第一次建套接字时才初始化 Winsock；这里的套接字是直接向系统要的，要先初始化。
    WINSOCK.call_once(|| unsafe {
        let mut data: WSADATA = std::mem::zeroed();
        WSAStartup(WINSOCK_VERSION, &mut data);
    });
    unsafe {
        let socket = WSASocketW(
            i32::from(AF_INET),
            SOCK_STREAM,
            IPPROTO_TCP,
            null(),
            0,
            WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT,
        );
        if socket == INVALID_SOCKET {
            return Err(socket_error());
        }
        // 先交给标准库管理，后面任何一步失败都会随它一起关闭。
        let listener = TcpListener::from_raw_socket(socket as RawSocket);
        let exclusive: i32 = 1;
        let address = SOCKADDR_IN {
            sin_family: AF_INET,
            sin_port: 0,
            sin_addr: IN_ADDR {
                S_un: IN_ADDR_0 {
                    S_addr: u32::from_ne_bytes(LOOPBACK.octets()),
                },
            },
            sin_zero: [0; 8],
        };
        if setsockopt(
            socket,
            SOL_SOCKET,
            SO_EXCLUSIVEADDRUSE,
            (&exclusive as *const i32).cast(),
            std::mem::size_of_val(&exclusive) as i32,
        ) == SOCKET_ERROR
            || bind(
                socket,
                (&address as *const SOCKADDR_IN).cast::<SOCKADDR>(),
                std::mem::size_of_val(&address) as i32,
            ) == SOCKET_ERROR
            || listen(socket, LISTEN_BACKLOG) == SOCKET_ERROR
        {
            return Err(socket_error());
        }
        Ok(listener)
    }
}
/// 隧道里是交互式的小包，不等凑满再发。
fn prepare(stream: &TcpStream) -> io::Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_nodelay(true)
}
/// 监听只存在于这次调用之内。接受的连接必须和自己发起的那条四元组完全一致，
/// 所以拿到的一定是自己连过来的那一条，别的进程即使抢先连上也只会被关掉。
pub fn stream_pair() -> io::Result<(PrivateStream, PrivateStream)> {
    let listener = exclusive_listener()?;
    let local = TcpStream::connect(listener.local_addr()?)?;
    let own = local.local_addr()?;
    for _ in 0..PAIR_ACCEPT_ATTEMPTS {
        let (remote, peer) = listener.accept()?;
        if peer == own {
            prepare(&local)?;
            prepare(&remote)?;
            return Ok((local, remote));
        }
        crate::log("tunnel_peer_rejected", "foreign connection");
    }
    Err(io::Error::new(
        io::ErrorKind::ConnectionRefused,
        "another local program is contending for the jump channel",
    ))
}
/// 这条回环连接的发起端是不是本进程：系统的 TCP 表记着每条连接属于哪个进程。
/// 查不到（对方已经断开）或查表失败都按“不是”处理。
fn own_connection(peer: SocketAddr, listener_port: u16) -> bool {
    let SocketAddr::V4(peer) = peer else {
        return false;
    };
    let mut size = 0u32;
    let mut table: Vec<u32> = Vec::new();
    // 第一次只问需要多大；表会变，所以空间不够就按新的大小重来。
    loop {
        let status = unsafe {
            GetExtendedTcpTable(
                if table.is_empty() {
                    null_mut()
                } else {
                    table.as_mut_ptr().cast()
                },
                &mut size,
                0,
                u32::from(AF_INET),
                TCP_TABLE_OWNER_PID_CONNECTIONS,
                0,
            )
        };
        match status {
            ERROR_SUCCESS if !table.is_empty() => break,
            ERROR_SUCCESS | ERROR_INSUFFICIENT_BUFFER => {
                table = vec![0; (size as usize).div_ceil(std::mem::size_of::<u32>()).max(1)];
                size = std::mem::size_of_val(table.as_slice()) as u32;
            }
            _ => return false,
        }
    }
    let rows = unsafe {
        let header = table.as_ptr() as *const MIB_TCPTABLE_OWNER_PID;
        std::slice::from_raw_parts((*header).table.as_ptr(), (*header).dwNumEntries as usize)
    };
    // 表里的地址和端口都是网络字节序，端口在低 16 位。
    let port = |raw: u32| u16::from_be(raw as u16);
    let loopback = u32::from_ne_bytes(LOOPBACK.octets());
    let own = unsafe { GetCurrentProcessId() };
    *peer.ip() == LOOPBACK
        && rows.iter().any(|row| {
            row.dwLocalAddr == loopback
                && port(row.dwLocalPort) == peer.port()
                && port(row.dwRemotePort) == listener_port
                && row.dwOwningPid == own
        })
}
/// 只认连接地址的驱动（MySQL、HTTP）经这个本地入口进隧道；只接受本进程发起的连接，
/// 接到之后立刻关闭监听，所以监听口最多存在到驱动连上为止。
pub struct Adapter {
    listener: std::cell::RefCell<Option<TcpListener>>,
    port: u16,
    address: String,
}
impl Adapter {
    pub fn open() -> io::Result<Self> {
        let listener = exclusive_listener()?;
        listener.set_nonblocking(true)?;
        let address = listener.local_addr()?;
        Ok(Self {
            listener: std::cell::RefCell::new(Some(listener)),
            port: address.port(),
            address: address.to_string(),
        })
    }
    /// 交给驱动的连接地址：这里是 `127.0.0.1:端口`。
    pub fn address(&self) -> &str {
        &self.address
    }
    /// 不阻塞。`Ok(None)` 表示还没有连接，或来的是别的进程（已拒绝并记录）。
    pub fn accept(&self) -> io::Result<Option<PrivateStream>> {
        let mut listener = self.listener.borrow_mut();
        let accepted = match listener.as_ref() {
            Some(open) => open.accept(),
            None => return Err(io::ErrorKind::NotConnected.into()),
        };
        match accepted {
            Ok((stream, peer)) if own_connection(peer, self.port) => {
                listener.take();
                prepare(&stream)?;
                Ok(Some(stream))
            }
            Ok(_) => {
                crate::log("tunnel_peer_rejected", "foreign process");
                Ok(None)
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(None),
            Err(e) => Err(e),
        }
    }
}

#[cfg(test)]
mod private_tunnel_tests {
    use super::*;
    use std::{
        io::{Read, Write},
        time::{Duration, Instant},
    };
    const HELPER_ADDRESS: &str = "WARDEN_TEST_PEER_ADDRESS";
    const WAIT: Duration = Duration::from_secs(5);
    #[test]
    fn foreign_peer_helper() {
        let Ok(address) = std::env::var(HELPER_ADDRESS) else {
            return;
        };
        let mut stream = TcpStream::connect(address).unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        let _ = stream.read(&mut [0]);
    }
    fn accept_within(adapter: &Adapter) -> Option<PrivateStream> {
        let started = Instant::now();
        while started.elapsed() < WAIT {
            if let Some(stream) = adapter.accept().unwrap() {
                return Some(stream);
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        None
    }
    #[test]
    fn adapter_rejects_other_process_even_with_same_user() {
        let adapter = Adapter::open().unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "platform::windows::private_tunnel_tests::foreign_peer_helper",
            ])
            .env(HELPER_ADDRESS, adapter.address())
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        // 等别的进程真的连上并被拒绝，再用本进程连，证明两者被区别对待。
        let listener = adapter
            .listener
            .borrow()
            .as_ref()
            .unwrap()
            .try_clone()
            .unwrap();
        let started = Instant::now();
        let foreign = loop {
            if let Ok((stream, peer)) = listener.accept() {
                break Some((stream, peer));
            }
            if started.elapsed() > WAIT {
                break None;
            }
            std::thread::sleep(Duration::from_millis(2));
        };
        let rejected = foreign
            .as_ref()
            .is_some_and(|(_, peer)| !own_connection(*peer, adapter.port));
        drop((foreign, listener));
        let _ = child.kill();
        let _ = child.wait();
        let local = TcpStream::connect(adapter.address()).unwrap();
        assert!(
            accept_within(&adapter).is_some(),
            "own process was not accepted"
        );
        drop(local);
        assert!(rejected, "foreign process was not rejected");
        // 接到之后监听已经关闭，同一地址不再接受任何连接。
        assert!(adapter.accept().is_err());
        assert!(TcpStream::connect_timeout(&adapter.address().parse().unwrap(), WAIT).is_err());
    }
    #[test]
    fn adapter_port_cannot_be_bound_again() {
        let adapter = Adapter::open().unwrap();
        assert!(TcpListener::bind(adapter.address()).is_err());
    }
    #[test]
    fn pair_carries_bytes_both_ways() {
        let (mut local, mut remote) = stream_pair().unwrap();
        local.write_all(b"ping").unwrap();
        let mut buffer = [0; 4];
        remote.read_exact(&mut buffer).unwrap();
        assert_eq!(&buffer, b"ping");
        remote.write_all(b"pong").unwrap();
        local.read_exact(&mut buffer).unwrap();
        assert_eq!(&buffer, b"pong");
    }
}
