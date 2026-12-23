// 移植自 desktop/tests/onboarding.test.tsx（NSH 版）：步骤和断言照旧，夹具入口换成夹具函数。
import { onboardingFixture } from "./fixtures/onboarding";
import { open, test } from "./nsh";

const TITLE = "text:开始使用 Warden";

// 引导是纯介绍：点完三步就算完成，不要求真的添加连接或令牌；每一步背后切到对应页面。
test("首次进入弹出三步引导，点完即完成", async () => {
  const app = await open(onboardingFixture, {
    platform: "macos",
    width: 1100,
    height: 760,
  });
  await app.waitFor(TITLE);
  await app.waitFor("text:把数据库和服务器交给 Warden 保管");
  if (app.shows("text:上一步")) throw Error("第一步不应有上一步");
  await app.press("text:下一步");
  await app.waitFor("text:给 AI 工具发一张通行证");
  // 蒙版后面是令牌页
  await app.waitFor("text:接入 AI");
  await app.press("text:上一步");
  await app.waitFor("text:把数据库和服务器交给 Warden 保管");
  await app.press("text:下一步");
  await app.press("text:下一步");
  await app.waitFor("text:AI 做过什么，这里都有记录");
  if (app.shows("text:跳过")) throw Error("最后一步不需要跳过");
  await app.press("text:完成");
  await app.waitUntil(() => !app.shows(TITLE));
  // 结束后回到连接页，可以直接开始添加
  await app.waitFor("text:新增连接");
});

test("引导可以中途跳过", async () => {
  const app = await open(onboardingFixture, {
    platform: "macos",
    width: 1100,
    height: 760,
  });
  await app.waitFor(TITLE);
  await app.press("text:跳过");
  await app.waitUntil(() => !app.shows(TITLE));
});

test("已经在用的保险箱不弹引导，设置里可以重新显示", async () => {
  const app = await open(onboardingFixture, {
    platform: "macos",
    width: 1100,
    height: 760,
    host: { params: { existing: true } },
  });
  await app.waitFor("text:已有连接");
  await app.wait(300);
  if (app.shows(TITLE)) throw Error("已有数据仍弹出引导");
  await app.press("text:设置 >> nth=0");
  await app.scroll("text:外观", 1200);
  await app.press("text:重新显示");
  await app.waitFor(TITLE);
  await app.waitFor("text:把数据库和服务器交给 Warden 保管");
});
