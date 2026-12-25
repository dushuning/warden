//! 检查新版本、下载并安装。
//!
//! 更新通道是一条能让所有已安装的 Warden 运行新代码的路，而 Warden 解锁后手里是全部凭据，
//! 所以这里的规矩比别处严：
//! - 更新包必须带签名，用内置的公钥验过才安装；签名里绑定了版本号，旧版本的包不能冒充新版本。
//!   验签由官方更新插件完成，这里不自己实现。
//! - 永远不自动安装：检查只告诉页面“有新版本”，下载和安装要用户点了才开始。
//! - 页面只能调用这里的几个命令，拿不到插件本身的权限，也不能指定下载地址。
//! - 只有正式包检查更新；开发包和从源码运行的不检查。
//!
//! 各平台装的方式不同：macOS 由插件替换应用包；Windows 运行验过签的安装程序（就是用户手动
//! 下载的那一个，它本来就会关掉旧版本、装完重新打开）；Linux 只提醒，由用户自己装。
use serde::Serialize;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

/// 正式包的应用标识（打包脚本设的）。开发包的标识不同，不参与更新。
const RELEASE_IDENTIFIER: &str = "dev.local.warden";
/// 发布页：Linux 上、或一键安装失败时，让用户自己去下载。
const RELEASES_PAGE: &str = "https://github.com/dushuning/warden/releases/latest";
/// 查一次版本清单很快；等久了多半是网络不通，不必让页面一直等。
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
/// 安装包二十多 MB；给慢网络留足时间，但不能无限等下去。
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);

const ERR_UNSUPPORTED: &str = "update_unsupported";
const ERR_NOTHING_FOUND: &str = "update_not_found";
const ERR_BUSY: &str = "update_in_progress";
const ERR_CHECK: &str = "update_check_failed";
const ERR_DOWNLOAD: &str = "update_download_failed";
const ERR_INSTALL: &str = "update_install_failed";
const ERR_OPEN_PAGE: &str = "open_releases_failed";

/// 这个平台能不能点一下就装上。Linux 的包要系统权限才能装，而且界面还是实验性的，先只提醒。
const CAN_INSTALL: bool = cfg!(any(target_os = "macos", target_os = "windows"));

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Idle,
    Downloading,
    Installing,
    Failed,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    phase: Phase,
    downloaded: u64,
    /// 服务器没报大小时为空，页面只显示已下载多少。
    total: Option<u64>,
    /// 失败的种类（上面的 ERR_ 代号），页面按它显示说明。
    error: Option<&'static str>,
}

impl Default for Progress {
    fn default() -> Self {
        Self {
            phase: Phase::Idle,
            downloaded: 0,
            total: None,
            error: None,
        }
    }
}

#[derive(Default)]
pub struct Updates {
    /// 上一次检查到的新版本。安装用的就是它：页面不传版本号和地址。
    found: Mutex<Option<Update>>,
    progress: Mutex<Progress>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    /// 开发包、从源码运行时为 false：这时页面不显示任何更新相关的东西。
    supported: bool,
    can_install: bool,
    current: String,
    available: Option<Available>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Available {
    version: String,
    /// 发布说明，作者写的原文。
    notes: Option<String>,
}

/// 状态锁被毒化（某次更新线程崩了）时仍然取出里面的值：界面不该因此再也看不到更新状态。
fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn supported(app: &AppHandle) -> bool {
    app.config().identifier == RELEASE_IDENTIFIER
}

/// 有没有新版本。只查询，不下载。失败时返回错误代号，页面在自动检查时不打扰用户。
#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    updates: State<'_, Updates>,
) -> Result<UpdateStatus, String> {
    let current = app.package_info().version.to_string();
    if !supported(&app) {
        return Ok(UpdateStatus {
            supported: false,
            can_install: false,
            current,
            available: None,
        });
    }
    let found = async {
        app.updater_builder()
            .timeout(CHECK_TIMEOUT)
            .build()?
            .check()
            .await
    }
    .await
    .map_err(|e| {
        warden_core::log("update_check_failed", &e.to_string());
        ERR_CHECK.to_string()
    })?;
    let available = found.as_ref().map(|update| Available {
        version: update.version.clone(),
        notes: update.body.clone(),
    });
    warden_core::log(
        "update_checked",
        &format!(
            "current={current} available={}",
            available.as_ref().map_or("none", |a| a.version.as_str())
        ),
    );
    *lock(&updates.found) = found;
    Ok(UpdateStatus {
        supported: true,
        can_install: CAN_INSTALL,
        current,
        available,
    })
}

/// 页面轮询它来显示进度。不用事件推送：页面没有监听事件的权限，也不值得为这一处放开。
#[tauri::command]
pub fn update_progress(updates: State<'_, Updates>) -> Progress {
    lock(&updates.progress).clone()
}

/// 下载、验签、安装上一次检查到的那个版本，然后重新打开。用户点了才会走到这里。
/// 立刻返回，过程在后台进行；成功时应用会退出重开，失败时进度里带着原因。
#[tauri::command]
pub fn update_install(app: AppHandle, updates: State<'_, Updates>) -> Result<(), String> {
    if !supported(&app) || !CAN_INSTALL {
        return Err(ERR_UNSUPPORTED.into());
    }
    let update = lock(&updates.found)
        .clone()
        .ok_or_else(|| ERR_NOTHING_FOUND.to_string())?;
    {
        let mut progress = lock(&updates.progress);
        if matches!(progress.phase, Phase::Downloading | Phase::Installing) {
            return Err(ERR_BUSY.into());
        }
        *progress = Progress {
            phase: Phase::Downloading,
            ..Progress::default()
        };
    }
    warden_core::log("update_started", &format!("version={}", update.version));
    tauri::async_runtime::spawn(async move {
        if let Err(error) = download_and_install(&app, update).await {
            let updates = app.state::<Updates>();
            let mut progress = lock(&updates.progress);
            progress.phase = Phase::Failed;
            progress.error = Some(error);
        }
    });
    Ok(())
}

async fn download_and_install(app: &AppHandle, mut update: Update) -> Result<(), &'static str> {
    update.timeout = Some(DOWNLOAD_TIMEOUT);
    let on_chunk = {
        let app = app.clone();
        move |chunk: usize, total: Option<u64>| {
            let updates = app.state::<Updates>();
            let mut progress = lock(&updates.progress);
            progress.downloaded += chunk as u64;
            progress.total = total;
        }
    };
    // download 在返回之前已经用内置公钥验过签名；验不过就是一个错误，走不到安装。
    let bytes = update.download(on_chunk, || {}).await.map_err(|e| {
        warden_core::log("update_download_failed", &e.to_string());
        ERR_DOWNLOAD
    })?;
    lock(&app.state::<Updates>().progress).phase = Phase::Installing;
    install(app, &update, bytes).map_err(|e| {
        warden_core::log("update_install_failed", &e);
        ERR_INSTALL
    })
}

/// macOS：插件把应用包换成新的（先备份旧的，失败时放回去），然后重新启动。
#[cfg(target_os = "macos")]
fn install(app: &AppHandle, update: &Update, bytes: Vec<u8>) -> Result<(), String> {
    update.install(bytes).map_err(|e| e.to_string())?;
    warden_core::log("update_installed", &format!("version={}", update.version));
    app.restart();
}

/// 安装程序认的两个参数：不显示向导（只有进度条）、装完重新打开 Warden。
/// 后一个是 warden.iss 里自己定义的：静默安装默认不打开，脚本和测试要靠这个默认值。
#[cfg(target_os = "windows")]
const INSTALLER_ARGS: [&str; 2] = ["/SILENT", "/RELAUNCH"];

/// Windows：运行验过签的安装程序。它会先结束正在运行的 Warden（也就是本进程），装完再打开。
/// 字节是刚验过签的那一份，写进只有当前用户能进的临时目录后立刻运行，中间不经过别的程序。
#[cfg(target_os = "windows")]
fn install(app: &AppHandle, update: &Update, bytes: Vec<u8>) -> Result<(), String> {
    let dir = tempfile_dir().map_err(|e| e.to_string())?;
    let installer = dir.join(format!("Warden-{}-setup.exe", update.version));
    std::fs::write(&installer, bytes).map_err(|e| e.to_string())?;
    let mut command = std::process::Command::new(&installer);
    command.args(INSTALLER_ARGS);
    crate::shell::run_detached(command).map_err(|e| e.to_string())?;
    warden_core::log(
        "update_installer_started",
        &format!("version={}", update.version),
    );
    // 自己先正常退出（网关随之停下、保险箱锁定），不等安装程序来结束进程。
    app.exit(0);
    Ok(())
}

/// 每次更新用一个新的随机目录，免得别的程序事先在固定路径上放一个同名文件。
#[cfg(target_os = "windows")]
fn tempfile_dir() -> std::io::Result<std::path::PathBuf> {
    let dir = std::env::temp_dir().join(format!("warden-update-{}", warden_core::random_token()));
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn install(_app: &AppHandle, _update: &Update, _bytes: Vec<u8>) -> Result<(), String> {
    Err(ERR_UNSUPPORTED.into())
}

/// 打开发布页。地址是固定的，页面不能让它打开别的网址。
#[tauri::command]
pub fn open_releases_page() -> Result<(), String> {
    let mut command = std::process::Command::new(crate::gateway::FILE_OPENER);
    command.arg(RELEASES_PAGE);
    crate::shell::run_detached(command).map_err(|e| {
        warden_core::log("open_releases_failed", &e.to_string());
        ERR_OPEN_PAGE.to_string()
    })
}
