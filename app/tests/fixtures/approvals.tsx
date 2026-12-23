// 审批弹窗夹具：队列只在内存里，由各用例的网络桩提供；不接触网关和用户数据。
import { gatewayHealth, status, types } from "../../src/lib/store";
import { Approvals } from "../../src/ui/Approvals";
import { Text } from "../../src/ui/View";
import type { Fixture } from "../nsh";

export const approvalsFixture: Fixture = ({ params }) => {
  status.set({
    unlocked: true,
    loggedIn: true,
    requireWriteApproval: params.enabled !== false,
    approvalsInUse: params.enabled !== false,
  } as any);
  gatewayHealth.set("online");
  types.set([{ value: "mysql", label: "MySQL", category: "database", categoryLabel: "数据库" }]);
  return () => (
    <>
      <Text
        onPress={() =>
          status.update((s) =>
            s
              ? { ...s, requireWriteApproval: !s.requireWriteApproval, approvalsInUse: !s.approvalsInUse }
              : s,
          )
        }
      >
        Toggle approval
      </Text>
      <Text
        onPress={() =>
          status.update((s) => (s ? { ...s, uptimeSeconds: (s.uptimeSeconds ?? 0) + 1 } : s))
        }
      >
        Refresh health
      </Text>
      <Approvals />
    </>
  );
};
