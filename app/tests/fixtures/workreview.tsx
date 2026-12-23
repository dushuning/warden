// 工作回顾弹窗夹具：只有虚构的名称和模拟请求，保险箱里的数据不会进入回顾测试。
import { signal } from "../../src/lib/reactive";
import { connections, tokens } from "../../src/lib/store";
import { Text } from "../../src/ui/View";
import { WorkReviewDialog } from "../../src/ui/WorkReview";
import type { Fixture } from "../nsh";

export const workReviewFixture: Fixture = () => {
  tokens.set([{ id: "fixture", name: "Fixture AI" }] as any);
  connections.set([{ id: "db", name: "Fixture DB" }] as any);
  return () => {
    const shown = signal(true);
    return (
      <>
        <Text onPress={() => shown.set(true)}>Open review</Text>
        <WorkReviewDialog open={shown()} onClose={() => shown.set(false)} />
      </>
    );
  };
};
