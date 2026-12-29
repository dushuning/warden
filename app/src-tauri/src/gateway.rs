//! 进程内网关：在本进程的线程里运行 `warden_core::server::serve`，并替界面转发管理接口。
//!
//! 界面不直接请求网关：网关拒绝来源不是自己的浏览器请求（防网页打本机端口），
//! 而 WebView 的来源是 `tauri://localhost`。由这里转发，网关的跨站防护一条都不用放宽。
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::State;

const GATEWAY_THREAD: &str = "warden-gateway";
const CLI_NAME: &str = "warden-gateway";
/// 界面只能经转发访问管理接口；AI 接口（/mcp）用令牌，不属于界面。
const ADMIN_PREFIX: &str = "/api/admin/";
const SESSION_HEADER: &str = "X-Warden-Session";
const JSON_CONTENT_TYPE: &str = "application/json";
/// 与命令行客户端的管理请求期限一致：测试连接等操作可能要等远端超时。
const ADMIN_REQUEST_TIMEOUT: Duration = Duration::from_secs(70);
/// 测试连接要逐跳等远端应答，页面给它留了 90 秒（`app/src/lib/api.ts`）。转发必须等得比页面久：
/// 否则转发先断，页面报“连不上网关”，而不是测试本身的结果。
const CONNECTION_TEST_TIMEOUT: Duration = Duration::from_secs(100);
/// 测试连接的两个接口（未保存的 `connections/test`、已保存的 `connections/<id>/test`）都以它结尾。
const CONNECTION_TEST_PATH_SUFFIX: &str = "/test";
/// 钥匙串解锁要等人在系统的验证框里确认。页面给这一步留了 130 秒（`app/src/lib/api.ts` 的
/// `KEYCHAIN_TIMEOUT_MS`），转发必须等得比页面久：否则 70 秒时转发先断，页面报“连不上网关”，
/// 而人随后确认，保险箱解锁了，会话却没人接收，界面还停在锁屏。
const KEYCHAIN_REQUEST_TIMEOUT: Duration = Duration::from_secs(140);
const KEYCHAIN_PATH_SUFFIX: &str = "/unlock-keychain";
const ALLOWED_METHODS: [&str; 3] = ["GET", "POST", "DELETE"];

/// 返回给界面的是错误代号而不是文字：显示文字集中在前端的文案文件里。
const ERR_PATH: &str = "path_not_allowed";
const ERR_METHOD: &str = "method_not_allowed";
const ERR_UNREACHABLE: &str = "gateway_unreachable";
const ERR_INVALID_RESPONSE: &str = "invalid_response";
const ERR_OPEN_LOG: &str = "open_log_failed";
/// 各平台“用默认程序打开文件或网址”的系统命令，写绝对路径或系统程序名，不经 shell。
#[cfg(target_os = "macos")]
pub const FILE_OPENER: &str = "/usr/bin/open";
#[cfg(target_os = "windows")]
pub const FILE_OPENER: &str = "explorer.exe";
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub const FILE_OPENER: &str = "xdg-open";

/// 网关没起来的原因：text 是英文原文（写日志、兜底显示），code 是网关自己报的原因代码
/// （有的话），界面按代码换成能照着做的说明，不去匹配文字。
#[derive(Clone)]
struct Failure {
    text: String,
    code: Option<&'static str>,
}
pub struct Gateway {
    port: u16,
    dir: PathBuf,
    /// 网关线程退出的原因；界面据此显示“启动失败”而不是一直等待。
    failure: Arc<Mutex<Option<Failure>>>,
    client: reqwest::Client,
    /// 这次运行临时生成、只在内存里的随机值：网关只认带着它的请求是“界面发来的”。
    /// 钥匙串解锁靠它挡住本机别的进程——那条接口会把管理会话交给调用方。不落盘、不进日志。
    shell_key: String,
}

impl Gateway {
    /// 端口和数据目录与命令行网关用同一套规则，两边不会各说各的。
    pub fn from_env() -> Self {
        let port = warden_core::configured_port();
        let dir = warden_core::data_dir();
        // 回环请求不走系统代理、不跟随重定向：会话头不能被带到网关以外的地方。
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(ADMIN_REQUEST_TIMEOUT)
            .build()
            .expect("build the loopback HTTP client");
        Self {
            port,
            dir,
            failure: Arc::default(),
            client,
            shell_key: warden_core::random_token(),
        }
    }

    /// 网关的工作线程都在本进程里，进程结束它们随之结束，不会留下占着端口的孤儿。
    pub fn start(&self) {
        let (dir, port, failure) = (self.dir.clone(), self.port, self.failure.clone());
        let shell_key = self.shell_key.clone();
        // 清掉上一次的失败原因：界面靠它判断“这一次”有没有起来。
        *lock(&self.failure) = None;
        let spawned = std::thread::Builder::new()
            .name(GATEWAY_THREAD.into())
            .spawn(move || {
                // 旧版把网关装成过后台服务的用户升级上来时，那个服务还占着端口：先请它退场。
                // 卸载失败不拦启动——接下来绑定端口会失败，界面照常给出“端口被占用”的说明。
                match warden_core::service::retire(port) {
                    Ok(true) => {
                        warden_core::log("legacy_service_retired", "launchd service removed")
                    }
                    Ok(false) => {}
                    Err(e) => warden_core::log("legacy_service_retire_failed", &format!("{e:#}")),
                }
                let host = warden_core::server::Host::Embedded {
                    cli: bundled_cli(),
                    shell_key,
                };
                // serve 只在出错（端口被占、数据目录已有网关）或工作线程全部结束时返回。
                let stopped = match warden_core::server::serve(dir, port, host) {
                    Ok(()) => Failure {
                        text: "gateway workers stopped".to_string(),
                        code: None,
                    },
                    Err(e) => Failure {
                        text: format!("{e:#}"),
                        code: warden_core::reasons::of(&e).map(|reason| reason.code),
                    },
                };
                warden_core::log("embedded_gateway_stopped", &stopped.text);
                *lock(&failure) = Some(stopped);
            });
        if let Err(e) = spawned {
            warden_core::log("embedded_gateway_spawn_failed", &e.to_string());
            *lock(&self.failure) = Some(Failure {
                text: e.to_string(),
                code: None,
            });
        }
    }
}

/// 网关线程崩溃不该连带界面：锁被毒化时仍然取出里面的值。
fn lock(failure: &Mutex<Option<Failure>>) -> std::sync::MutexGuard<'_, Option<Failure>> {
    failure.lock().unwrap_or_else(|e| e.into_inner())
}

/// 随包分发的命令行网关和界面程序放在同一个目录里（macOS 包内是 Contents/MacOS）。
/// AI 工具的命令行接入要指向它，而不是指向界面程序。找不到时返回 None，网关退回报告当前程序。
fn bundled_cli() -> Option<PathBuf> {
    let cli = std::env::current_exe()
        .ok()?
        .parent()?
        .join(format!("{CLI_NAME}{}", std::env::consts::EXE_SUFFIX));
    if !cli.is_file() {
        warden_core::log("bundled_cli_missing", "status reports the shell executable");
        return None;
    }
    Some(cli)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayInfo {
    port: u16,
    failure: Option<String>,
    /// 网关自己报的原因代码；系统层面的失败（端口被占）没有。
    failure_code: Option<&'static str>,
}

const LOCK_PATH: &str = "/api/admin/lock";
const HTTP_OK: u16 = 200;

impl Gateway {
    /// 托盘菜单的“锁定”。托盘在界面壳里，拿不到页面内存里的会话；网关对带着界面壳密钥的
    /// 锁定请求不要求会话（锁定只会收回访问），别的接口照旧要。已经锁着时网关照常应答。
    pub async fn lock_vault(&self) {
        let request = AdminRequest {
            method: "POST".into(),
            path: LOCK_PATH.into(),
            body: None,
            session: None,
        };
        match forward(&self.client, self.port, &self.shell_key, &request).await {
            Ok(response) if response.status == HTTP_OK => {
                warden_core::log("tray_lock", "result=locked");
            }
            Ok(response) => {
                warden_core::log(
                    "tray_lock",
                    &format!("result=refused status={}", response.status),
                );
            }
            Err(kind) => warden_core::log("tray_lock", &format!("result=failed kind={kind}")),
        }
    }
}

/// 界面启动时先问一次：网关在哪个端口、有没有起来。
#[tauri::command]
pub fn gateway_info(gateway: State<'_, Gateway>) -> GatewayInfo {
    let failure = lock(&gateway.failure).clone();
    GatewayInfo {
        port: gateway.port,
        failure: failure.as_ref().map(|failure| failure.text.clone()),
        failure_code: failure.and_then(|failure| failure.code),
    }
}

/// 界面上的“重试”：只有上一次确实没起来才再起一个，已经在跑的网关不会被重复启动。
/// 典型场景是端口被旧版 Warden 占着，用户退出旧版后回来点重试。
#[tauri::command]
pub fn gateway_retry(gateway: State<'_, Gateway>) {
    if lock(&gateway.failure).is_none() {
        return;
    }
    warden_core::log("embedded_gateway_retry", "previous start failed");
    gateway.start();
}

/// 用系统默认程序打开网关日志。路径由这里按数据目录算出，页面传不进任意路径。
#[tauri::command]
pub fn open_gateway_log(gateway: State<'_, Gateway>) -> Result<(), String> {
    let log = warden_core::log_path(&gateway.dir);
    let mut command = std::process::Command::new(FILE_OPENER);
    command.arg(&log);
    crate::shell::run_detached(command).map_err(|e| {
        warden_core::log("open_log_failed", &e.to_string());
        ERR_OPEN_LOG.to_string()
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminRequest {
    method: String,
    path: String,
    body: Option<Value>,
    session: Option<String>,
}

#[derive(Serialize)]
pub struct AdminResponse {
    status: u16,
    body: Value,
}

/// 组装发给网关的请求。单独成函数是为了能在不起网关的情况下测试它的形状。
/// 页面给的路径拼成的、真正要请求的地址；不在管理接口之下就拒绝。
///
/// 判断放在解析之后：地址库会先丢掉制表符和换行，再把 `%2e%2e` 当成 `..` 归一化，所以只看
/// 原始字符串里有没有 `..` 是不够的——`/api/admin/%2e%2e/%2e%2e/mcp` 能通过那种检查，实际
/// 发到的是 `/mcp`。在最终的地址上判断，库怎么归一化都不影响结论。
fn admin_url(port: u16, path: &str) -> Result<reqwest::Url, String> {
    let rejected = || ERR_PATH.to_string();
    if !path.starts_with(ADMIN_PREFIX) {
        return Err(rejected());
    }
    let url =
        reqwest::Url::parse(&format!("http://127.0.0.1:{port}{path}")).map_err(|_| rejected())?;
    if !url.path().starts_with(ADMIN_PREFIX) {
        return Err(rejected());
    }
    Ok(url)
}

/// 转发期限要长于页面对钥匙串解锁和连接测试的等待时间。
fn request_timeout(url: &reqwest::Url) -> Duration {
    if url.path().ends_with(KEYCHAIN_PATH_SUFFIX) {
        KEYCHAIN_REQUEST_TIMEOUT
    } else if url.path().ends_with(CONNECTION_TEST_PATH_SUFFIX) {
        CONNECTION_TEST_TIMEOUT
    } else {
        ADMIN_REQUEST_TIMEOUT
    }
}

fn build_admin_request(
    client: &reqwest::Client,
    port: u16,
    shell_key: &str,
    request: &AdminRequest,
) -> Result<reqwest::RequestBuilder, String> {
    let method: reqwest::Method = request.method.parse().map_err(|_| ERR_METHOD.to_string())?;
    let url = admin_url(port, &request.path)?;
    let timeout = request_timeout(&url);
    let mut outgoing = client
        .request(method, url)
        .timeout(timeout)
        // 网关要求写请求一律声明 JSON（挡住网页用简单表单请求改本机状态），没有请求体的也一样：
        // “测试连接”“锁定”这类 POST 不带内容，少了这个头会被网关以 415 拒绝。
        .header(reqwest::header::CONTENT_TYPE, JSON_CONTENT_TYPE)
        // 每个转发的请求都带：页面拿不到这个值，本机别的进程也拿不到。
        .header(warden_core::server::SHELL_KEY_HEADER, shell_key);
    if let Some(session) = &request.session {
        outgoing = outgoing.header(SESSION_HEADER, session);
    }
    if let Some(body) = &request.body {
        let bytes = serde_json::to_vec(body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        outgoing = outgoing.body(bytes);
    }
    Ok(outgoing)
}

/// 转发一次管理接口请求。地址固定为本机网关、路径限定在管理接口之下，
/// 所以即使页面内容出了问题，也不能借这条命令访问别的主机或 AI 接口。
#[tauri::command]
pub async fn admin_request(
    gateway: State<'_, Gateway>,
    request: AdminRequest,
) -> Result<AdminResponse, String> {
    forward(&gateway.client, gateway.port, &gateway.shell_key, &request).await
}

/// 转发的全部逻辑；不依赖界面壳的状态，冒烟测试直接调用它对着真实网关跑。
async fn forward(
    client: &reqwest::Client,
    port: u16,
    shell_key: &str,
    request: &AdminRequest,
) -> Result<AdminResponse, String> {
    if admin_url(port, &request.path).is_err() {
        warden_core::log("admin_proxy_rejected", "reason=path");
        return Err(ERR_PATH.into());
    }
    if !ALLOWED_METHODS.contains(&request.method.as_str()) {
        warden_core::log("admin_proxy_rejected", "reason=method");
        return Err(ERR_METHOD.into());
    }
    let response = build_admin_request(client, port, shell_key, request)?
        .send()
        .await
        .map_err(|e| {
            // 只记是哪一类失败：请求体里可能有主密码或凭据，不能进日志。
            warden_core::log(
                "admin_proxy_failed",
                if e.is_timeout() {
                    "kind=timeout"
                } else {
                    "kind=network"
                },
            );
            ERR_UNREACHABLE.to_string()
        })?;
    let status = response.status().as_u16();
    let body = response
        .json()
        .await
        .map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
    Ok(AdminResponse { status, body })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHELL_KEY_FIXTURE: &str = "shell-key-fixture";

    fn request(method: &str, body: Option<Value>) -> reqwest::Request {
        let admin = AdminRequest {
            method: method.into(),
            path: "/api/admin/connections/abc/test".into(),
            body,
            session: Some("session-fixture".into()),
        };
        build_admin_request(&reqwest::Client::new(), 7799, SHELL_KEY_FIXTURE, &admin)
            .unwrap()
            .build()
            .unwrap()
    }

    /// 页面内容出了问题也借不了这条通道去访问管理接口以外的地址，换什么写法都一样。
    #[test]
    fn only_admin_paths_are_forwarded_however_they_are_spelled() {
        const PORT: u16 = 7799;
        for path in [
            "/api/admin/status",
            "/api/admin/connections/abc/test",
            "/api/admin/audit-task?tokenId=a%2Fb&taskId=t_1",
            "/api/admin/approvals/id%20with%20space",
        ] {
            let url = admin_url(PORT, path).unwrap_or_else(|_| panic!("{path}"));
            assert!(url.path().starts_with(ADMIN_PREFIX), "{url}");
            assert_eq!(url.host_str(), Some("127.0.0.1"));
            assert_eq!(url.port(), Some(PORT));
        }
        for path in [
            "/mcp",
            "/api/admin",
            "/api/admin/../../mcp",
            "/api/admin/%2e%2e/%2e%2e/mcp",
            "/api/admin/.%2E/%2e./mcp",
            "/api/admin/.\t./.\n./mcp",
            "/api/admin/x/../../../mcp",
            "@evil.example/api/admin/status",
            "http://evil.example/api/admin/status",
            "",
        ] {
            assert!(admin_url(PORT, path).is_err(), "{path:?}");
        }
    }

    /// 钥匙串解锁等的是人，期限要比页面那边的长；其余请求不变。
    #[test]
    fn the_keychain_unlock_waits_longer_than_other_requests() {
        let timeout = |path: &str| request_timeout(&admin_url(7799, path).unwrap());
        assert_eq!(
            timeout("/api/admin/connections/test"),
            CONNECTION_TEST_TIMEOUT
        );
        assert_eq!(
            timeout("/api/admin/connections/c1/test"),
            CONNECTION_TEST_TIMEOUT
        );
        assert_eq!(
            timeout("/api/admin/unlock-keychain"),
            KEYCHAIN_REQUEST_TIMEOUT
        );
        assert_eq!(timeout("/api/admin/unlock"), ADMIN_REQUEST_TIMEOUT);
        assert_eq!(
            timeout("/api/admin/audit?q=/unlock-keychain"),
            ADMIN_REQUEST_TIMEOUT
        );
        assert!(KEYCHAIN_REQUEST_TIMEOUT > ADMIN_REQUEST_TIMEOUT);
    }

    /// 回归：不带请求体的 POST（测试连接、锁定）也必须声明 JSON，否则网关回 415。
    #[test]
    fn bodyless_writes_still_declare_json() {
        let built = request("POST", None);
        assert_eq!(
            built.headers()[reqwest::header::CONTENT_TYPE],
            JSON_CONTENT_TYPE
        );
        assert_eq!(built.headers()[SESSION_HEADER], "session-fixture");
        // 少了这个头，钥匙串解锁会被网关当成别的进程发来的而拒绝。
        assert_eq!(
            built.headers()[warden_core::server::SHELL_KEY_HEADER],
            SHELL_KEY_FIXTURE
        );
        assert!(built.body().is_none());
        assert_eq!(
            built.url().as_str(),
            "http://127.0.0.1:7799/api/admin/connections/abc/test"
        );
    }

    #[test]
    fn json_body_is_sent_as_is() {
        let built = request("POST", Some(serde_json::json!({"password":"p"})));
        assert_eq!(
            built.headers()[reqwest::header::CONTENT_TYPE],
            JSON_CONTENT_TYPE
        );
        assert_eq!(
            built.body().unwrap().as_bytes().unwrap(),
            br#"{"password":"p"}"#
        );
    }

    // ---------- 真实网关冒烟 ----------
    // 组件测试用的是通道替身，测不到“页面 → 转发 → 网关”这一段（少一个请求头就全军覆没）。
    // 这里把进程内网关真的起起来，用和界面完全相同的转发函数走一遍主要的读写操作。
    // 默认不跑（要占端口）：经 `npm run test:smoke` 运行，它保证测试端口、临时数据目录和禁用钥匙串。

    const TEST_PORT: u16 = 7799;
    const SMOKE_MASTER: &str = "smoke-master-1";
    const HTTP_UNAUTHORIZED: u16 = 401;
    const READY_ATTEMPTS: u32 = 100;
    const READY_POLL: Duration = Duration::from_millis(100);

    async fn call(
        gateway: &Gateway,
        method: &str,
        path: &str,
        body: Option<Value>,
        session: Option<&str>,
    ) -> AdminResponse {
        let request = AdminRequest {
            method: method.into(),
            path: path.into(),
            body,
            session: session.map(str::to_string),
        };
        forward(&gateway.client, gateway.port, &gateway.shell_key, &request)
            .await
            .unwrap_or_else(|e| panic!("{method} {path} 转发失败：{e}"))
    }

    #[test]
    #[ignore = "占用 7799，经 npm run test:smoke 运行"]
    fn smoke_real_gateway_round_trip() {
        let gateway = Gateway::from_env();
        // 三道保险：只在测试端口、临时目录、禁用钥匙串时运行，绝不碰真实的网关和保险箱。
        assert_eq!(gateway.port, TEST_PORT, "冒烟测试只能用测试端口");
        assert!(
            gateway.dir.starts_with(std::env::temp_dir()) || gateway.dir.starts_with("/tmp"),
            "冒烟测试只能用临时数据目录：{}",
            gateway.dir.display()
        );
        assert_eq!(
            std::env::var("WARDEN_KEYCHAIN_MODE").as_deref(),
            Ok("disabled"),
            "冒烟测试必须禁用钥匙串"
        );
        gateway.start();
        tauri::async_runtime::block_on(async {
            let mut ready = false;
            for _ in 0..READY_ATTEMPTS {
                let probe = AdminRequest {
                    method: "GET".into(),
                    path: "/api/admin/status".into(),
                    body: None,
                    session: None,
                };
                if forward(&gateway.client, gateway.port, &gateway.shell_key, &probe)
                    .await
                    .is_ok()
                {
                    ready = true;
                    break;
                }
                assert!(lock(&gateway.failure).is_none(), "网关没有起来");
                tokio_sleep(READY_POLL).await;
            }
            assert!(ready, "网关迟迟没有就绪");

            let status = call(&gateway, "GET", "/api/admin/status", None, None).await;
            assert_eq!(status.body["service"], "app");
            assert_eq!(status.body["serviceSupported"], false);
            assert_eq!(status.body["initialized"], false);

            let setup = call(
                &gateway,
                "POST",
                "/api/admin/setup",
                Some(serde_json::json!({"password": SMOKE_MASTER})),
                None,
            )
            .await;
            assert_eq!(setup.status, HTTP_OK, "{}", setup.body);
            let session = setup.body["session"].as_str().expect("会话").to_string();
            let session = Some(session.as_str());

            // SQLite 不需要外部服务：一个空文件就是合法的空数据库。
            let database = gateway.dir.join("smoke.db");
            std::fs::write(&database, b"").unwrap();
            let saved = call(
                &gateway,
                "POST",
                "/api/admin/connections",
                Some(serde_json::json!({"type":"sqlite","name":"冒烟库","filePath":database,"environment":"staging"})),
                session,
            )
            .await;
            assert_eq!(saved.status, HTTP_OK, "{}", saved.body);
            // 准生产不指定权限时默认只读。
            assert_eq!(saved.body["readonly"], true);
            let id = saved.body["id"].as_str().expect("连接 id").to_string();

            // 不带请求体的写请求：这一步曾因为缺少 Content-Type 被网关以 415 拒绝。
            let tested = call(
                &gateway,
                "POST",
                &format!("/api/admin/connections/{id}/test"),
                None,
                session,
            )
            .await;
            assert_eq!(tested.status, HTTP_OK, "{}", tested.body);

            let issued = call(
                &gateway,
                "POST",
                "/api/admin/tokens",
                Some(serde_json::json!({"name":"冒烟令牌","connections":[id],"expiresInDays":1})),
                session,
            )
            .await;
            assert_eq!(issued.status, HTTP_OK, "{}", issued.body);
            let listed = call(&gateway, "GET", "/api/admin/tokens", None, session).await;
            assert_eq!(listed.body.as_array().map(Vec::len), Some(1));
            // 列表接口永远不回传令牌原文。
            assert!(listed.body[0].get("token").is_none());

            let removed = call(
                &gateway,
                "DELETE",
                &format!("/api/admin/connections/{id}"),
                None,
                session,
            )
            .await;
            assert_eq!(removed.status, HTTP_OK, "{}", removed.body);

            // 托盘的“锁定”：没有会话，只凭界面壳的密钥；锁上之后页面的会话一并作废。
            gateway.lock_vault().await;
            let status = call(&gateway, "GET", "/api/admin/status", None, session).await;
            assert_eq!(status.body["unlocked"], false, "{}", status.body);
            assert_eq!(status.body["loggedIn"], false, "{}", status.body);
            let locked = call(&gateway, "POST", "/api/admin/lock", None, session).await;
            assert_eq!(locked.status, HTTP_OK, "{}", locked.body);
            let after = call(&gateway, "GET", "/api/admin/connections", None, session).await;
            assert_eq!(after.status, HTTP_UNAUTHORIZED);

            // 页面借不了这条通道去访问 AI 接口或用别的方法。
            for (method, path) in [("POST", "/mcp"), ("PUT", "/api/admin/settings")] {
                let request = AdminRequest {
                    method: method.into(),
                    path: path.into(),
                    body: None,
                    session: None,
                };
                assert!(
                    forward(&gateway.client, gateway.port, &gateway.shell_key, &request)
                        .await
                        .is_err()
                );
            }
        });
        // 进程内运行时网关自己把日志写进数据目录。
        assert!(warden_core::log_path(&gateway.dir).is_file());
    }

    /// 测试里的等待：不引入额外依赖，借阻塞线程池睡一下。
    async fn tokio_sleep(duration: Duration) {
        let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(duration)).await;
    }
}
