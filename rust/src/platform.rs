//! 操作系统差异集中在这里：私有文件与目录、单实例锁、随父进程退出、终端回显、进程内隧道。
//! 其他模块只调用这里的函数，不各自写 `cfg`，这样每个平台给出的保证能在一处看全。
#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::*;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;
