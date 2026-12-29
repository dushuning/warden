// 移植自 desktop/tests/ux.test.tsx（NSH 版）。「放弃确认允许继续编辑…」和「复制为新连接…」两条已在 connections.test.tsx 里。
import { gatewayHealthFixture } from "./fixtures/gatewayhealth";
import { passwordFixture } from "./fixtures/password";
import { tokensFixture } from "./fixtures/tokens";
import { open, test } from "./nsh";

for (const colorScheme of ["light", "dark"] as const) {
  test(`密码眼睛图标切换不改值且禁用时不可用 ${colorScheme}`, async () => {
    const app = await open(passwordFixture, {
      platform: "macos",
      width: 500,
      height: 240,
      colorScheme,
    });
    if (app.texts().includes("显示") || app.texts().includes("隐藏"))
      throw Error("仍显示显隐文字");
    await app.press("label:显示密码");
    await app.waitFor("label:隐藏密码");
    if (app.value("label:测试密码") !== "fixture-secret")
      throw Error("切换导致值丢失");
    await app.press("label:隐藏密码");
    await app.waitFor("label:显示密码");
    await app.press("text:切换禁用");
    if (app.enabled("label:显示密码")) throw Error("禁用字段仍可显隐");
  });
}

// 这条用例要真等一轮 5 秒的定时器，超过默认的单条用例时限，所以单独放宽。
const LONG_WAIT_TEST_TIMEOUT_MS = 15000;
test("未选范围不能签发令牌，错误留在表单并只提交所选连接", async () => {
  const app = await open(tokensFixture, {
    platform: "macos",
    width: 1000,
    height: 720,
  });
  await app.press("text:接入 AI");
  await app.waitUntil(() => app.enabled("text:下一步：确认授权"));
  await app.press("label:选择 Cursor");
  await app.press("text:下一步：确认授权");
  await app.press("text:创建令牌并继续");
  await app.waitFor("text:请至少选择一个连接");
  await app.wait(5200);
  if (!app.shows("text:请至少选择一个连接")) throw Error("授权错误过早消失");
  await app.press("label:Fixture DB");
  await app.press("text:创建令牌并继续");
  await app.waitFor("text:令牌「Cursor」已就绪");
}, LONG_WAIT_TEST_TIMEOUT_MS);

test("健康轮询不会重建编辑器，断线仍保留草稿并可恢复", async () => {
  const app = await open(gatewayHealthFixture, {
    platform: "macos",
    width: 1000,
    height: 720,
  });
  await app.waitFor("text:新增连接");
  await app.press("text:新增连接");
  await app.type("label:连接名", "轮询期间的草稿");
  // 第三次状态请求正常，第四次失败；首两次为启动探测与状态读取。
  await app.wait(10500);
  if (app.value("label:连接名") !== "轮询期间的草稿")
    throw Error("健康轮询重建了编辑器");
  await app.waitFor("text:网关连接中断");
  await app.press("text:重试");
  await app.waitFor("text:网关在线");
  if (app.value("label:连接名") !== "轮询期间的草稿")
    throw Error("恢复连接丢失草稿");
}, 30000);

test("编辑授权范围的关闭保护与保存后的列表范围一致", async () => {
  const app = await open(tokensFixture, {
    platform: "macos",
    width: 1000,
    height: 720,
  });
  await app.press("label:编辑 Test AI");
  await app.press("label:全部连接（含未来新增）");
  let dialogs = 0;
  app.onDialog((dialog) =>
    dialog.buttons.includes("放弃修改")
      ? ++dialogs === 1
        ? "继续编辑"
        : "放弃修改"
      : null,
  );
  await app.press("text:取消");
  await app.waitFor("text:已授权 0 个连接 · 其中 0 个可写或允许额外命令");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("text:修改「Test AI」的范围"));
  await app.press("label:编辑 Test AI");
  await app.waitFor("text:已授权 2 个连接 · 其中 1 个可写或允许额外命令");
  await app.press("label:全部连接（含未来新增）");
  await app.press("label:Fixture DB");
  await app.press("text:保存");
  await app.waitUntil(() => !app.shows("text:修改「Test AI」的范围"));
  await app.waitFor("text:Fixture DB");
});

// 最终权限 = 连接权限 × 令牌收紧，签发和改范围前要把每条连接实际能做什么说清楚。
test("编辑范围时列出每条连接的实际权限，全部连接提示含未来新增", async () => {
  const app = await open(tokensFixture, {
    platform: "macos",
    width: 1000,
    height: 720,
  });
  await app.press("label:编辑 Test AI");
  await app.waitFor("text:这个令牌实际能做什么");
  // 夹具令牌是「全部连接」：摘要列出现有连接并提示未来新增也包含
  await app.waitFor("text:Fixture DB：只读");
  await app.waitFor("text:Ops：只读，外加 1 条命令");
  await app.waitFor("text:以后新增的连接也会自动包含，按各自连接的权限。");
  // 收紧为只读后只剩查看命令：额外放行的 curl 不再可用，摘要直接说“只读”
  await app.press("label:访问权限 Ops");
  await app.press("text:仅只读");
  await app.waitFor("text:Ops：只读");
  if (app.texts().some((t) => t.includes("外加 1 条命令")))
    throw new Error("收紧为只读后不该还显示额外命令");
  await app.press("label:全部连接（含未来新增）");
  await app.waitFor("text:没有可访问的连接。");
  if (app.texts().some((t) => t.includes("以后新增的连接也会自动包含")))
    throw new Error("限定范围时不该提示包含未来连接");
  await app.press("label:Fixture DB");
  await app.waitFor("text:Fixture DB：只读");
  app.onDialog((dialog) =>
    dialog.buttons.includes("放弃修改") ? "放弃修改" : null,
  );
  await app.press("text:取消");
});

