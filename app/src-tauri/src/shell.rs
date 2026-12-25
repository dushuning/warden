//! 窗口与托盘的生命周期：点 × 只隐藏窗口，程序留在托盘里，网关继续运行；
//! 托盘菜单的“退出”或系统的退出才结束进程，网关随进程一起结束。
use tauri::{
    AppHandle, Manager, RunEvent, Window, WindowEvent,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};

const MAIN_WINDOW: &str = "main";
const TRAY_ID: &str = "warden";
const MENU_OPEN_ID: &str = "open";
const MENU_QUIT_ID: &str = "quit";
const MENU_LOCK_ID: &str = "lock";
// 托盘菜单由系统在页面之外绘制，文字只能放在这一侧。
const TRAY_TOOLTIP: &str = "Warden";
/// 托盘菜单的文字：打开、锁定、退出。界面的语言是页面定的（用户可以不跟随系统），
/// 所以页面加载后会告诉这里用哪一种；在那之前先用中文，和以前的版本一样。
struct MenuLabels {
    open: &'static str,
    lock: &'static str,
    quit: &'static str,
}
const MENU_LABELS_ZH: MenuLabels = MenuLabels {
    open: "打开 Warden",
    lock: "锁定",
    quit: "退出 Warden",
};
const MENU_LABELS_EN: MenuLabels = MenuLabels {
    open: "Open Warden",
    lock: "Lock",
    quit: "Quit Warden",
};
/// 页面用这个值表示英文界面；其他值一律按中文。
const LANGUAGE_ENGLISH: &str = "en";
const EXIT_OK: i32 = 0;
const ERR_BEEP: &str = "beep_failed";
/// 托盘图标单独编进程序，不借用默认窗口图标（那个只有 32 像素，高分屏上发虚）。
/// macOS 用单色的“模板”图：系统按菜单栏的深浅自动着色，和系统自带的菜单栏图标一致。
/// 源文件是同目录的 tray-template.svg。
#[cfg(target_os = "macos")]
const TRAY_ICON: tauri::image::Image<'static> = tauri::include_image!("icons/tray-template.png");
/// 其他平台的托盘习惯用彩色的应用图标。
#[cfg(not(target_os = "macos"))]
const TRAY_ICON: tauri::image::Image<'static> = tauri::include_image!("icons/128x128.png");

/// 托盘、Dock 图标和第二次启动都走这里，把已有的窗口带回前台。
pub fn show_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        warden_core::log("main_window_missing", "action=show");
        return;
    };
    // 先让 Dock 图标回来：没有 Dock 图标的程序拿不到前台，窗口会出现在别的窗口后面。
    set_dock_icon(app, true);
    // 最小化或被隐藏的窗口都要能回来；任何一步失败都不该让程序崩掉。
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// 窗口放不进屏幕工作区时应有的内容区大小；放得下返回 None，不动用户看到的默认大小。
/// 三个参数都是物理像素的（宽，高）：内容区、含标题栏和边框的整窗、屏幕去掉任务栏后的工作区。
#[cfg(any(target_os = "windows", test))]
fn fitted_inner_size(inner: (u32, u32), outer: (u32, u32), work: (u32, u32)) -> Option<(u32, u32)> {
    if outer.0 <= work.0 && outer.1 <= work.1 {
        return None;
    }
    // 标题栏和边框的大小不随窗口缩小而变，从工作区里扣掉它们才是内容区能用的大小。
    let frame = (
        outer.0.saturating_sub(inner.0),
        outer.1.saturating_sub(inner.1),
    );
    Some((
        inner.0.min(work.0.saturating_sub(frame.0)),
        inner.1.min(work.1.saturating_sub(frame.1)),
    ))
}

/// 首次打开的 1100×700 在高缩放的小屏幕上放不下（1080p、150% 缩放时工作区只有约 680 高），
/// 底部会伸到任务栏后面。启动时按所在屏幕的工作区缩小并居中；放得下时什么都不做。
/// 只在 Windows 上做：macOS 的窗口管理器自己会把新窗口限制在屏幕内。
#[cfg(target_os = "windows")]
pub fn fit_to_work_area(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    let (Ok(inner), Ok(outer), Ok(Some(monitor))) = (
        window.inner_size(),
        window.outer_size(),
        window.current_monitor(),
    ) else {
        warden_core::log("window_fit_skipped", "reason=geometry_unavailable");
        return;
    };
    let work = monitor.work_area().size;
    let Some((width, height)) = fitted_inner_size(
        (inner.width, inner.height),
        (outer.width, outer.height),
        (work.width, work.height),
    ) else {
        return;
    };
    let resized = window
        .set_size(tauri::PhysicalSize::new(width, height))
        .and_then(|()| window.center());
    match resized {
        Ok(()) => warden_core::log("window_fitted", &format!("inner={width}x{height}")),
        Err(e) => warden_core::log("window_fit_failed", &e.to_string()),
    }
}

/// 有写操作等待人工审批时由页面调用：窗口可能正藏在托盘里，不带回来的话请求只会默默超时。
#[tauri::command]
pub fn bring_to_front(app: AppHandle) {
    warden_core::log("attention_requested", "action=show_main_window");
    show_main_window(&app);
}

/// 起一个不关心结果的系统程序，并在它结束后回收。只丢掉句柄的话，子进程退出后会一直以
/// 僵尸进程的样子挂在 Warden 名下：Warden 在托盘里一开几周，每来一次审批提示音就多一个。
pub fn run_detached(mut command: std::process::Command) -> std::io::Result<()> {
    let mut child = command.spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// 审批到来时的系统提示音。命令和参数都是固定的，页面传不进任何内容。
#[tauri::command]
pub fn system_beep() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let (program, arguments): (&str, &[&str]) = ("/usr/bin/osascript", &["-e", "beep 1"]);
    #[cfg(target_os = "windows")]
    let (program, arguments): (&str, &[&str]) = ("rundll32.exe", &["user32.dll,MessageBeep"]);
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let (program, arguments): (&str, &[&str]) = ("true", &[]);
    let mut command = std::process::Command::new(program);
    command.args(arguments);
    run_detached(command).map_err(|e| {
        warden_core::log("beep_failed", &e.to_string());
        ERR_BEEP.to_string()
    })
}

/// 点 × 不结束程序：否则网关会跟着停，正在用的 AI 工具全部断开。
pub fn hide_instead_of_close(window: &Window, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        api.prevent_close();
        if let Err(e) = window.hide() {
            warden_core::log("window_hide_failed", &e.to_string());
            return;
        }
        // 窗口确实隐藏了才收起 Dock 图标，否则会留下一个切不回去的窗口。
        set_dock_icon(window.app_handle(), false);
    }
}

/// macOS 上“缩到托盘”的意思是 Dock 里也不再有图标，只留菜单栏图标；窗口回来时图标一起回来。
/// Windows 的任务栏按钮随窗口隐藏自动消失，不需要处理。
fn set_dock_icon(app: &AppHandle, visible: bool) {
    #[cfg(target_os = "macos")]
    if let Err(e) = app.set_dock_visibility(visible) {
        warden_core::log("dock_visibility_failed", &e.to_string());
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, visible);
}

fn tray_menu(app: &AppHandle, labels: &MenuLabels) -> tauri::Result<Menu<tauri::Wry>> {
    let open = MenuItem::with_id(app, MENU_OPEN_ID, labels.open, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, MENU_QUIT_ID, labels.quit, true, None::<&str>)?;
    // 锁定放在托盘里：人要离开的时候，不用先把窗口叫出来再去点侧栏。
    let lock = MenuItem::with_id(app, MENU_LOCK_ID, labels.lock, true, None::<&str>)?;
    Menu::with_items(
        app,
        &[&open, &lock, &PredefinedMenuItem::separator(app)?, &quit],
    )
}

/// 页面定下语言后调用：把托盘菜单换成同一种语言。菜单项的 id 不变，点击后的行为不变。
#[tauri::command]
pub fn set_menu_language(app: AppHandle, language: String) -> Result<(), String> {
    let labels = if language == LANGUAGE_ENGLISH {
        &MENU_LABELS_EN
    } else {
        &MENU_LABELS_ZH
    };
    let menu = tray_menu(&app, labels).map_err(|e| e.to_string())?;
    match app.tray_by_id(TRAY_ID) {
        Some(tray) => tray.set_menu(Some(menu)).map_err(|e| e.to_string()),
        // 托盘没装上（极少数桌面环境）时没有菜单可换，不算错误。
        None => Ok(()),
    }
}

pub fn install_tray(app: &AppHandle) -> tauri::Result<()> {
    let menu = tray_menu(app, &MENU_LABELS_ZH)?;
    let tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(TRAY_TOOLTIP)
        .menu(&menu)
        // 各平台的习惯不同：macOS 点菜单栏图标出菜单；Windows 左键打开窗口、右键出菜单。
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_OPEN_ID => show_main_window(app),
            MENU_LOCK_ID => {
                let app = app.clone();
                // 菜单回调在主线程上，请求放到后台去发；页面在下一次状态轮询时自己回到锁屏。
                tauri::async_runtime::spawn(async move {
                    app.state::<crate::gateway::Gateway>().lock_vault().await;
                });
            }
            MENU_QUIT_ID => {
                warden_core::log("quit_requested", "source=tray");
                app.exit(EXIT_OK);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if !cfg!(target_os = "macos")
                && let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    tray.icon(TRAY_ICON)
        .icon_as_template(cfg!(target_os = "macos"))
        .build(app)?;
    Ok(())
}

pub fn handle_run_event(app: &AppHandle, event: RunEvent) {
    match event {
        // 窗口最小化时 Dock 图标还在，点它要把窗口带回来。
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_main_window(app),
        RunEvent::Exit => warden_core::log("app_exiting", "gateway stops with this process"),
        _ => {
            let _ = app;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fitted_inner_size;

    /// 这台开发机的情况：1080p、125% 缩放，默认窗口放得下，不应被改动。
    #[test]
    fn window_that_fits_is_left_alone() {
        assert_eq!(
            fitted_inner_size((1375, 875), (1393, 922), (1920, 1030)),
            None
        );
    }

    /// 1080p、150% 缩放：工作区 1920×1020，默认窗口连标题栏高 1107，要缩到工作区以内。
    #[test]
    fn tall_window_shrinks_to_the_work_area() {
        let (inner, outer, work) = ((1650, 1050), (1672, 1107), (1920, 1020));
        let fitted = fitted_inner_size(inner, outer, work).expect("窗口超出工作区");
        assert_eq!(fitted, (1650, 963));
        // 缩小后整窗（内容区加原来的标题栏和边框）正好不超出工作区。
        assert!(fitted.1 + (outer.1 - inner.1) <= work.1);
    }

    /// 宽和高都放不下时两个方向都缩；工作区比边框还小也不会下溢。
    #[test]
    fn both_dimensions_shrink_without_underflow() {
        assert_eq!(
            fitted_inner_size((1650, 1050), (1672, 1107), (1280, 680)),
            Some((1258, 623))
        );
        assert_eq!(
            fitted_inner_size((1650, 1050), (1672, 1107), (10, 10)),
            Some((0, 0))
        );
    }
}
