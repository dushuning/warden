// 移植自 desktop/tests/hostkeys.test.tsx（NSH 版）：步骤和断言照旧，夹具入口换成夹具函数。
import { hostKeysFixture } from "./fixtures/hostkeys";
import {open,test} from "./nsh";
test("指纹可以核对，移除前必须验证主密码",async()=>{
 const app=await open(hostKeysFixture,{platform:"macos",width:1000,height:720});
 await app.press("text:管理…");
 await app.waitFor("text:SHA256:fixture-host-fingerprint");
 await app.screenshot("/tmp/warden-hostkeys-review.png");
 await app.press("label:移除信任 fixture.internal:22");
 if(app.enabled("text:移除信任"))throw Error("空密码不应允许移除");
 await app.type("text:主密码","wrong");
 await app.press("text:移除信任");
 await app.waitUntil(()=>!app.enabled("text:移除信任"));
 await app.waitFor("text:SHA256:fixture-host-fingerprint");
 await app.type("text:主密码","fixture-master");
 await app.press("text:移除信任");
 await app.waitFor("text:还没有已记录的 SSH 服务器指纹");
});
