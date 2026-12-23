// 只挂真实的审计页：记录全部来自各用例的网络桩，结果是确定的。
import { Audit } from "../../src/screens/Audit";
import type { Fixture } from "../nsh";

export const auditFixture: Fixture = () => () => <Audit />;
