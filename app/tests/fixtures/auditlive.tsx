// 审计页作为当前页：只有这样自动刷新的定时器才会工作；数据仍然只来自网络桩。
import { page } from "../../src/lib/store";
import { Audit } from "../../src/screens/Audit";
import type { Fixture } from "../nsh";

export const auditLiveFixture: Fixture = () => {
  page.set("audit");
  return () => <Audit />;
};
