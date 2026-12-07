"use strict";
const test=require("node:test"), assert=require("node:assert/strict"), fs=require("node:fs"),os=require("node:os"),path=require("node:path"),crypto=require("node:crypto");
const express=require("express");
const {SecurityObserver}=require("../src/security-observer");
const {registrationPlan,restoreRegistration}=require("../src/observer-registration");
const {isTransferredGrant}=require("../src/observer-handoff");
function fixture(t) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"observer-registration-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 let now=Date.now()-600000;
 const hub=new SecurityObserver({directory:dir,now:()=>now,getBot:()=>null});
 const source=hub.register("PC anterior");hub.setAccounts(source.observerId,[{id:"same-account",alias:"GPT1",command:"/gpt1"}]);hub.heartbeat(source.observerId,{running:true});
 now+=300000;
 const target=hub.register("PC revinculada");hub.setAccounts(target.observerId,[{id:"same-account",alias:"GPT1",command:"/gpt1"}]);hub.heartbeat(target.observerId,{running:true});
 const snapshot={accountId:"same-account",capturedAt:new Date(now).toISOString(),refreshedAt:new Date(now-1000).toISOString(),sessions:[{key:"a".repeat(64),current:true}]};
 hub.setSnapshots(target.observerId,[snapshot]);
 return {hub,source,target,dir,now};
}
test("reparar la misma instalación conserva restricciones y evidencia y elimina el conflicto",t=>{
 const {hub,source,target,dir,now}=fixture(t);
 hub.change(d=>{
   d.grants.push({id:"grant-pending",observerId:source.observerId,accountId:"same-account",command:"/gpt1",memberId:"member01",until:now+60000,baselineKeys:["a".repeat(64)]});
   d.events.push({id:"old-event",observerId:source.observerId,accountId:"same-account",eventType:"revision_manual",source:"manual"});
   d.events.push({id:"new-event",observerId:target.observerId,accountId:"same-account",eventType:"revision_manual",source:"manual"});
   d.snapshots.push({...d.snapshots[0],observerId:source.observerId,capturedAt:new Date(now-60000).toISOString()});
 });
 const before=structuredClone(hub.data),plan=registrationPlan(hub,source.observerId,target.observerId);
 assert.equal(hub.reserveSession("owner",{command:"/gpt1",memberId:"other-member"}).reason,"session_read_unavailable");
 restoreRegistration(hub,source.observerId,target.observerId,plan.expectedPlan);
 assert.equal(hub.authenticate(source.token),null);assert.equal(hub.authenticate(target.token).id,target.observerId);
 assert.equal(hub.publicStatus(target.observerId)[0].accounts[0].diagnostics.enabledCopies,1);
 assert.equal(hub.data.events.length,before.events.length);assert.ok(hub.data.events.every(e=>e.observerId===target.observerId));
 assert.equal(hub.data.snapshots.length,1);assert.equal(hub.data.snapshots[0].capturedAt,new Date(now).toISOString());
 assert.deepEqual(hub.data.grants[0].baselineKeys,before.grants[0].baselineKeys);
 assert.equal(hub.reserveSession("owner",{command:"/gpt1",memberId:"member01"}).allowed,false,"preserva el cupo ocupado");
 assert.equal(hub.reserveSession("owner",{command:"/gpt1",memberId:"other-member"}).allowed,true);
 const saved=JSON.parse(fs.readFileSync(path.join(dir,"backups",fs.readdirSync(path.join(dir,"backups"))[0]),"utf8"));
 assert.deepEqual(saved,before);
});
test("se conserva el relevo anterior de asociaciones al reparar el registro",t=>{
 const {hub,source,target,now}=fixture(t);
 hub.change(d=>{
   const original={id:"initial-grant",observerId:"previous-observer",accountId:"initial-account",memberId:"member01",command:"/gpt1",emissionId:"emission01",until:now};
   const evidenceHash=crypto.createHash("sha256").update(JSON.stringify(original)).digest("hex");
   original.transferredTo={handoffId:"handoff01",observerId:source.observerId,accountId:"same-account",grantId:"moved-grant"};
   d.grants.push(original,{...original,id:"moved-grant",observerId:source.observerId,accountId:"same-account",transferredTo:undefined});
   d.handoffs.push({id:"handoff01",sourceObserverId:"previous-observer",sourceAccountId:"initial-account",targetObserverId:source.observerId,targetAccountId:"same-account",grantTransfers:[{sourceGrantId:"initial-grant",targetGrantId:"moved-grant",evidenceHash}]});
 });
 assert.equal(isTransferredGrant(hub.data.grants[0],hub.data),true);
 const p=registrationPlan(hub,source.observerId,target.observerId);restoreRegistration(hub,source.observerId,target.observerId,p.expectedPlan);
 assert.equal(isTransferredGrant(hub.data.grants[0],hub.data),true);
 assert.equal(hub.data.grants[1].observerId,target.observerId);
});
test("no une cuentas por comando, no repara dos lectores vivos ni cambia datos sin plan",t=>{
 for(const kind of ["different_id","live","stale","logout","plan"]){
   const {hub,source,target,now}=fixture(t),before=structuredClone(hub.data);
   if(kind==="different_id")hub.data.observers[1].accounts[0].id="other-account";
   if(kind==="live")hub.data.observers[0].lastSeen=new Date(now).toISOString();
   if(kind==="stale")hub.data.snapshots[0].capturedAt=new Date(now-300001).toISOString();
   if(kind==="logout")hub.data.revocations.push({observerId:source.observerId,state:"executing"});
   const bytes=JSON.stringify(hub.data);
   assert.throws(()=>restoreRegistration(hub,source.observerId,target.observerId,"invalid"));
   assert.equal(JSON.stringify(hub.data),bytes);
 }
});
test("solo el propietario puede previsualizar o reparar una vinculación",async t=>{
 const {hub,source,target}=fixture(t),app=express();app.use(express.json());app.use("/api/observer",hub.router(()=>null));
 const server=app.listen(0,"127.0.0.1");await new Promise(r=>server.once("listening",r));t.after(()=>server.close());
 const response=await fetch(`http://127.0.0.1:${server.address().port}/api/observer/repair-registration`,{method:"POST",headers:{authorization:`Bearer ${target.token}`,"Content-Type":"application/json"},body:JSON.stringify({sourceId:source.observerId,targetId:target.observerId})});
 assert.equal(response.status,403);
});
