// 只使用虚构密码，验证共享输入组件的显隐与禁用状态。
import { signal } from "../../src/lib/reactive";
import { Button } from "../../src/ui/Button";
import { Input } from "../../src/ui/Input";
import { Text, View } from "../../src/ui/View";
import type { Fixture } from "../nsh";

export const passwordFixture: Fixture = () => {
  const value = signal("fixture-secret");
  const disabled = signal(false);
  return () => (
    <View class="p-6 gap-4">
      <Input label="测试密码" value={value()} onChange={(v) => value.set(v)} masked disabled={disabled()} />
      <Button onPress={() => disabled.update((v) => !v)}>切换禁用</Button>
      <Text>{() => value()}</Text>
    </View>
  );
};
