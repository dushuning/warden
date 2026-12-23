// 粘贴 ssh 命令预填连接表单：解析规则。
import { expect, test } from "vitest";
import { jumpHost, parseSshCommand } from "../src/lib/sshImport";

test("解析常见的 ssh 命令写法", () => {
  expect(parseSshCommand("ssh deploy@10.0.1.30")).toEqual({
    host: "10.0.1.30",
    user: "deploy",
    port: undefined,
    identityFile: undefined,
    proxyJump: undefined,
  });
  expect(
    parseSshCommand("ssh -p 2222 -i ~/.ssh/id_ed25519 -J ops@bastion:2200 deploy@app.example.test uptime"),
  ).toEqual({
    host: "app.example.test",
    user: "deploy",
    port: 2222,
    identityFile: "~/.ssh/id_ed25519",
    proxyJump: "ops@bastion:2200",
  });
  // 选项和参数连写、-o 写法、目标里自带端口、带引号的路径
  expect(parseSshCommand('ssh -p2222 -l root -o IdentityFile="/keys/my key" host.test')).toMatchObject({
    host: "host.test",
    user: "root",
    port: 2222,
    identityFile: "/keys/my key",
  });
  expect(parseSshCommand("ssh ssh://ops@jump.test:2200/")).toMatchObject({ host: "jump.test", user: "ops", port: 2200 });
  expect(parseSshCommand("ssh -4 -v -L 8080:localhost:80 web")).toMatchObject({ host: "web" });
  expect(parseSshCommand("ssh [2001:db8::1]:2222")).toMatchObject({ host: "2001:db8::1", port: 2222 });
  // 命令行的 -p 优先于目标里的端口
  expect(parseSshCommand("ssh -p 22 host.test:2200")).toMatchObject({ port: 22 });
});

test("不是 ssh 命令、缺目标或端口无效时不乱填", () => {
  expect(parseSshCommand("deploy@10.0.1.30")).toBeNull();
  expect(parseSshCommand("ssh")).toBeNull();
  expect(parseSshCommand("ssh -p 2222")).toBeNull();
  expect(parseSshCommand("sshd host")).toBeNull();
  expect(parseSshCommand("ssh -p 99999 host.test")).toMatchObject({ host: "host.test", port: undefined });
});

test("跳板取第一级的主机名", () => {
  expect(jumpHost("ops@bastion:2200")).toBe("bastion");
  expect(jumpHost("first,second")).toBe("first");
  expect(jumpHost("bastion")).toBe("bastion");
});
