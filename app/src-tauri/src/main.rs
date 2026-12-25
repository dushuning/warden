//! Warden 桌面程序：界面壳和网关在同一个进程里，窗口关闭只是隐藏，彻底退出时两者一起结束。
// 发布版在 Windows 上不带控制台窗口。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod gateway;
mod shell;
mod update;

use tauri::Manager;

fn main() {
    let app = tauri::Builder::default()
        // 必须排在最前：第二个实例在这里就退出，不会再去抢网关的端口和数据目录锁。
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            warden_core::log("second_instance", "action=focus_existing_window");
            shell::show_main_window(app);
        }))
        // 系统的确认框和文件选择框：替代 NSH 版里调 osascript / PowerShell 的做法。
        .plugin(tauri_plugin_dialog::init())
        // 检查、下载和验签由官方插件完成；页面不直接用它，只经 update 模块里的几个命令。
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(gateway::Gateway::from_env())
        .manage(update::Updates::default())
        .invoke_handler(tauri::generate_handler![
            gateway::gateway_info,
            gateway::gateway_retry,
            gateway::open_gateway_log,
            gateway::admin_request,
            shell::bring_to_front,
            shell::system_beep,
            shell::set_menu_language,
            autostart::autostart_status,
            autostart::autostart_set,
            update::update_check,
            update::update_progress,
            update::update_install,
            update::open_releases_page
        ])
        .setup(|app| {
            app.state::<gateway::Gateway>().start();
            shell::install_tray(app.handle())?;
            autostart::refresh(app.handle());
            #[cfg(target_os = "windows")]
            shell::fit_to_work_area(app.handle());
            Ok(())
        })
        .on_window_event(shell::hide_instead_of_close)
        .build(tauri::generate_context!())
        .expect("build the Warden desktop shell");
    app.run(shell::handle_run_event);
}
