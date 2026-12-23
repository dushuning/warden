// Reserve only the isolated test label/port; refuse to overwrite any pre-existing launch agent.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
const PORT=7799, LABEL=`dev.local.warden.${PORT}`, DOMAIN=`gui/${process.getuid()}`;
const plist=path.join(os.homedir(),'Library','LaunchAgents',`${LABEL}.plist`);
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'warden-service-test-'));
const exe=path.resolve('target/release/warden-gateway');
let child,installed=false,claimed=false,session;
const status=()=>fetch(`http://127.0.0.1:${PORT}/api/admin/status`,{signal:AbortSignal.timeout(500)}).then(r=>r.json()).catch(()=>null);
const wait=async(check,message)=>{for(let i=0;i<100;i++){if(await check())return;await delay(150);}throw new Error(`${message}\n${fs.existsSync(path.join(dir,'gateway.log'))?fs.readFileSync(path.join(dir,'gateway.log'),'utf8'):''}`);};
const request=async(route,body)=>{const res=await fetch(`http://127.0.0.1:${PORT}/api/admin/${route}`,{method:'POST',headers:{'Content-Type':'application/json',...(session?{'X-Warden-Session':session}:{})},body:JSON.stringify(body)});const value=await res.json();assert.equal(res.status,200,JSON.stringify(value));return value;};
const stop=async()=>{if(child&&child.exitCode===null){const exit=once(child,'exit');child.kill();await exit;}child=null;};
const loaded=()=>{try{execFileSync('/bin/launchctl',['print',`${DOMAIN}/${LABEL}`],{stdio:'pipe'});return true;}catch{return false;}};
try{
 assert.equal(fs.existsSync(plist),false,'test plist already exists');assert.equal(loaded(),false,'test launch agent already loaded');assert.equal(await status(),null,'7799 already in use');claimed=true;
 child=spawn(exe,['serve',String(PORT)],{env:{...process.env,WARDEN_KEYCHAIN_MODE:"disabled",WARDEN_HOME:dir,WARDEN_PORT:String(PORT)},stdio:'ignore'});
 await wait(async()=>!!(await status()),'manual start failed');
 session=(await request('setup',{password:'service-test-master'})).session;
 let ticket=(await request('handover/prepare',{mode:'launchd'})).ticket;
 await request('service/install',{});installed=true;
 await wait(async()=>(await status())?.service==='launchd','handover did not start launchd');
 assert.equal((await status()).unlocked,false);assert.equal((await status()).dataDir,dir);assert.equal((await status()).backend,'rust');
 await stop();assert.equal((await status()).service,'launchd','launchd must survive the original parent');
 session=(await request('handover/resume',{ticket})).session;
 assert.equal((await status()).unlocked,true);
 await request('service/stop',{});await wait(async()=>!(await status()),'stop did not stop launchd');assert.equal(fs.existsSync(plist),true);
 execFileSync(exe,['service','start'],{env:{...process.env,WARDEN_KEYCHAIN_MODE:"disabled",WARDEN_PORT:String(PORT)},stdio:'pipe'});await wait(async()=>(await status())?.service==='launchd','service start failed');
 assert.equal((await status()).unlocked,false,'ordinary restart must stay locked');
 session=(await request('unlock',{password:'service-test-master'})).session;
 // The NSH-era child gateway is gone, so a handover can only target launchd now.
 const refused=await fetch(`http://127.0.0.1:${PORT}/api/admin/handover/prepare`,{method:'POST',headers:{'Content-Type':'application/json','X-Warden-Session':session},body:JSON.stringify({mode:'child'})});
 assert.equal(refused.ok,false,'handover to the removed child mode must be refused');
 await request('service/uninstall',{});await wait(async()=>!(await status())&&!fs.existsSync(plist),'uninstall did not clean service');installed=false;
 console.log(JSON.stringify({event:'rust_service_verified',checks:['install-handover','restart-locked','parent-independent','stop-retains-plist','start','child-handover-refused','uninstall']}));
}finally{
 await stop();if(claimed&&(installed||fs.existsSync(plist))){if(fs.existsSync(plist))fs.unlinkSync(plist);if(loaded())execFileSync('/bin/launchctl',['bootout',`${DOMAIN}/${LABEL}`],{stdio:'pipe'});}
 fs.rmSync(dir,{recursive:true,force:true});
}
