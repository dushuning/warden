// 移植自 desktop/tests/polish.test.tsx（NSH 版）：步骤和断言照旧，夹具入口换成夹具函数。
import { experienceFixture } from "./fixtures/experience";
// Real screens with virtual audit traffic verify filters and acknowledgement boundaries together.
import { open, test, type StubRequest } from "./nsh";
const response = (body: unknown) => ({ status: 200, body });
const base = (r: StubRequest) => r.url.endsWith("/settings") ? response({auditRetentionDays:15,autoLock:"never"})
  : r.url.includes("/audit-denials?") ? response({latest:0,count:0})
  : r.url.includes("/audit?") ? response({total:0,items:[]}) : response({});

test("未勾选连接不显示权限下拉，勾选后才出现", async () => {
 const app=await open(experienceFixture,{platform:"macos",width:1000,height:720,network:{"*":base}});
 await app.press("label:编辑 Cursor · 业务开发 >> nth=0");
 await app.waitFor("label:访问权限 订单分析库");
 await app.press("label:订单分析库");
 if(app.shows("label:访问权限 订单分析库"))throw Error("未授权连接仍然显示权限控件");
 await app.press("label:订单分析库");
 await app.waitFor("label:访问权限 订单分析库");
 await app.screenshot("/tmp/warden-polish-scope.png");
});

// 比一轮未读拒绝轮询（5 秒）略长。
const DENIAL_POLL_WAIT_MS = 7000;
test("审计默认只看 AI，管理员可选，已读确认不吞掉之后的新拒绝", async () => {
 let latest=41;
 const handler=(r:StubRequest)=>{
  const url=new URL(r.url);
  if(url.pathname.endsWith("/audit-denials"))return response({latest:latest,count:Number(url.searchParams.get("after"))>=latest?0:latest===41?2:1});
  if(url.pathname.endsWith("/audit"))return response({total:1,items:[{id:latest,ts:"2026-11-06T06:00:00Z",client:url.searchParams.get("actor")==="admin"?"管理员":"Fixture AI",via:url.searchParams.get("actor")==="admin"?"app":"mcp",connection:"",status:"denied",content:url.searchParams.get("actor")==="admin"?"管理员记录":"AI 拒绝记录"}]});
  return base(r);
 };
 const app=await open(experienceFixture,{platform:"macos",width:1000,height:720,host:{params:{dataDir:`/tmp/warden-unread-${Date.now()}`}},network:{"*":handler}});
 await app.waitFor("text:2");
 await app.press("text:审计");await app.waitFor("text:2 条未读拒绝");
 const audits=()=>app.requests().filter(r=>new URL(r.url).pathname.endsWith("/audit"));
 if(new URL(audits()[0].url).searchParams.get("actor")!=="ai")throw Error("审计默认没有过滤管理员");
 await app.press("label:筛选");await app.press("label:所有 AI");await app.press("text:管理员操作");await app.waitFor("text:管理员记录");
 await app.press("text:标为已读");await app.waitUntil(()=>!app.shows("text:2 条未读拒绝"));
 await app.waitUntil(()=>app.requests().some(r=>r.url.includes("/audit-denials?after=41")));
 latest=42;
 // 未读拒绝 5 秒轮询一次，而适配层的 waitFor 最多等 3 秒，所以这里改用可以等更久的 waitUntil。
 await app.waitUntil(()=>app.shows("text:1 条未读拒绝"),{timeout:DENIAL_POLL_WAIT_MS});
 await app.press("text:只看拒绝");await app.waitFor("text:AI 拒绝记录");
 const query=new URL(audits().at(-1)!.url).searchParams;
 if(query.get("actor")!=="ai"||query.get("status")!=="denied")throw Error("只看拒绝未恢复 AI 来源筛选");
 // 点开看过即算已读，不必再点一次「标为已读」
 await app.waitUntil(()=>!app.shows("text:1 条未读拒绝"));
 await app.screenshot("/tmp/warden-polish-unread.png");
},30000);
