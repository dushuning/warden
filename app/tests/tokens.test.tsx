// 令牌页的接入向导与诊断：从 NSH 版的 tokens.test.tsx 原样移植。
import { tokensFixture } from "./fixtures/tokens";
import { open, test, type App } from "./nsh";
import { expect } from "vitest";
import type { Token } from "../src/lib/api";
import { EXPIRY_WARNING_DAYS, renewalDue } from "../src/screens/tokens/model";
const access = async (app: App) => {
  await app.press("label:操作 Test AI");
  await app.chooseMenuItem("接入…");
};
const openAccess = async () => {
  const app = await open(tokensFixture, {
    platform: "macos",
    width: 1100,
    height: 720,
  });
  await access(app);
  await app.type("text:主密码", "fixture-master");
  await app.press("text:继续");
  await app.waitFor("text:接入 AI 工具");
  await app.waitUntil(() => app.enabled("text:一键全局接入"));
  return app;
};
test("检测后选择工具一键全局接入、更新及保留手动备用", async () => {
  const app = await openAccess();
  if (app.texts().some((t) => t === "wd_testfixture"))
    throw new Error("默认界面不应直接展示令牌");
  await app.press("label:选择 Cursor");
  await app.press("text:一键全局接入");
  await app.waitFor("text:配置已写入");
  await app.waitFor("text:原配置备份：/fixture/mcp.json.warden-backup-test");
  app.onDialog((d) => (d.buttons.includes("更新配置") ? "更新配置" : null));
  if (app.enabled("text:已配置")) throw new Error("完成后不应重复写入");
  await app.press("text:手动接入 / 查看令牌");
  if (!app.texts().some((t) => t.includes("--scope user")))
    throw new Error("手动备用也必须默认为全局");
  if (app.texts().some((t) => t.includes("--scope local")))
    throw new Error("不应默认提供项目级配置");
  await app.press("text:完成");
  await access(app);
  await app.waitFor("text:再次输入主密码");
  if (app.texts().some((t) => t.includes("wd_testfixture")))
    throw new Error("关闭后令牌仍留在界面");
});
test("无法安全读取的配置不能一键覆盖", async () => {
  const app = await openAccess();
  await app.press("label:选择 VS Code");
  await app.waitFor("text:配置无法安全读取或格式有误，请检查文件后重试");
  if (app.enabled("text:一键全局接入")) throw new Error("无效配置允许写入");
});

test("首次接入先选工具再确认授权，可返回修改", async () => {
  const app = await open(tokensFixture, {
    platform: "macos",
    width: 1100,
    height: 720,
  });
  await app.press("text:接入 AI");
  await app.waitFor("text:1 选择工具");
  await app.waitUntil(() => app.enabled("text:下一步：确认授权"));
  await app.press("label:选择 Cursor");
  await app.press("text:下一步：确认授权");
  await app.waitFor("text:令牌名称");
  await app.press("text:上一步");
  await app.waitFor("text:1 选择工具");
  await app.press("text:下一步：确认授权");
  await app.waitFor("text:创建令牌并继续");
  await app.press("label:Fixture DB");
  await app.press("text:创建令牌并继续");
  await app.waitFor("text:令牌「Cursor」已就绪");
  await app.waitUntil(() => app.enabled("text:一键全局接入"));
  await app.press("text:一键全局接入");
  await app.waitFor("text:完成");
});

// 诊断把状态、配置和最近失败拼成一段可复制的结论；夹具里没有工具配置 Warden，结论应指向「接入」。
test("接入诊断给出结论并可复制", async () => {
  const app = await open(tokensFixture, {
    platform: "macos",
    width: 1100,
    height: 720,
  });
  await app.press("label:操作 Test AI");
  await app.chooseMenuItem("诊断…");
  await app.waitFor("text:接入诊断 · Test AI");
  // 夹具没有网关状态，结论按优先级落在"网关没有响应"
  await app.waitFor(
    "text:网关没有响应：确认 Warden 正在运行，后台服务模式可在终端执行 warden-gateway status。",
  );
  if (!app.texts().includes("  Cursor：已安装，未配置 Warden"))
    throw new Error("报告缺少工具配置状态");
  if (!app.texts().some((t) => t.startsWith("令牌：Test AI（wd_test…）")))
    throw new Error("报告缺少令牌行");
  if (
    app
      .texts()
      .some(
        (t) =>
          t.includes("hunter2") ||
          t.includes("DriverError") ||
          t.includes("fixture-secret"),
      )
  )
    throw new Error("错误原文或被拒参数进入了诊断报告");
  if (!app.texts().some((t) => t.includes("目标服务返回错误（原文见审计页）")))
    throw new Error("异常没有按分类显示");
  if (!app.texts().some((t) => t.includes("拒绝 Ops · 命令或参数不在允许范围")))
    throw new Error("拒绝没有按分类显示");
  if (!app.texts().includes("发现问题")) throw new Error("缺少结论标记");
  if (app.texts().some((t) => t.includes("wd_testfixture")))
    throw new Error("诊断报告不能出现令牌原文");
  await app.waitUntil(() => app.enabled("text:复制诊断报告"));
  await app.press("text:关闭");
});

test("工具检测失败仍可签发默认 90 天令牌并手动接入", async () => {
  const app = await open(tokensFixture, {
    platform: "macos",
    width: 1100,
    height: 800,
    host: { params: { detectError: true } },
  });
  await app.press("text:接入 AI");
  await app.waitFor("text:fixture detection unavailable");
  await app.press("text:跳过检测，手动接入");
  await app.waitFor("label:令牌名称");
  if (app.value("label:令牌名称") !== "手动接入")
    throw new Error("缺少手动名称");
  await app.waitFor("text:90 天");
  await app.press("label:Fixture DB");
  await app.press("text:创建令牌并继续");
  await app.waitFor("text:接入 AI 工具");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("wd_")));
  if (app.enabled("text:一键全局接入"))
    throw new Error("没有工具时不应尝试安装");
});
// 网关现在都随界面运行（service 为 app）；报告里的运行方式要是中文说明，不能露出内部取值。
test("诊断报告把随界面运行的网关写成中文说明", async () => {
  await open(tokensFixture, { platform: "macos", width: 1100, height: 720 });
  const { diagnose } = await import("../src/lib/diagnose");
  const { tokens } = await import("../src/lib/store");
  const { shellMessages } = await import("../src/lib/messages");
  const status = {
    requireWriteApproval: false,
    initialized: true,
    unlocked: true,
    loggedIn: true,
    dataDir: "/fixture",
    service: "app" as const,
  };
  const { lines } = await diagnose(tokens()[0], status, "http://127.0.0.1:7799");
  if (!lines[0].endsWith(` · ${shellMessages.serviceLabel.app}`))
    throw new Error(`运行方式没有显示成中文：${lines[0]}`);
});

test("续期按钮：进入到期提醒的那几天就出现，不等到过期", () => {
  const NOW = Date.parse("2026-12-02T00:00:00.000Z");
  const DAY = 86_400_000;
  const token = (expiresAt: string | null, extra: Partial<Token> = {}): Token => ({
    id: "t",
    name: "Claude Code",
    prefix: "wd_x",
    createdAt: "2026-11-01T00:00:00.000Z",
    expiresAt,
    ...extra,
  });
  const at = (days: number) => new Date(NOW + days * DAY).toISOString();
  expect(renewalDue(token(at(-1)), NOW)).toBe(true);
  expect(renewalDue(token(at(3)), NOW)).toBe(true);
  expect(renewalDue(token(at(EXPIRY_WARNING_DAYS)), NOW)).toBe(true);
  // 还早、永久有效、已吊销的都不给。
  expect(renewalDue(token(at(EXPIRY_WARNING_DAYS + 1)), NOW)).toBe(false);
  expect(renewalDue(token(null), NOW)).toBe(false);
  expect(renewalDue(token(at(-1), { revoked: true }), NOW)).toBe(false);
});
