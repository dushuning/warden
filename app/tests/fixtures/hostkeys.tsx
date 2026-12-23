// SSH 主机指纹管理夹具：没有真实的 SSH 密钥、密码或保险箱。
import { Settings } from "../../src/screens/Settings";
import type { Fixture } from "../nsh";

export const hostKeysFixture: Fixture = ({ setFetch }) => {
  let pins = {
    "fixture.internal:22": {
      fingerprint: "SHA256:fixture-host-fingerprint",
      firstSeenAt: "2026-11-05T00:00:00Z",
    },
  };
  setFetch(async (url, init) => {
    if (url.endsWith("/ssh-hostkeys")) return { ok: true, json: async () => pins };
    if (url.endsWith("/ssh-hostkeys/forget")) {
      const body = JSON.parse(String(init?.body));
      if (body.identity !== "fixture.internal:22" || body.fingerprint !== "SHA256:fixture-host-fingerprint")
        throw Error("Wrong fingerprint removed");
      if (body.password !== "fixture-master")
        return { ok: false, status: 400, json: async () => ({ error: "主密码错误" }) };
      pins = {} as typeof pins;
      return { ok: true, json: async () => ({ ok: true }) };
    }
    throw Error("Unexpected fixture request");
  });
  return () => <Settings />;
};
