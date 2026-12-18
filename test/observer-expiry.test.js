"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {SecurityObserver}=require("../src/security-observer");
const {JsonStore}=require("../src/store");
const {createInitialData}=require("../src/defaults");

function expiredFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),"gso-close-expiry-"));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  let now = Math.floor((Date.now()-86400000)/60000)*60000;
  const membership = {expired:true,expiryDate:"2000-01-01",revision:"original"};
  const hub = new SecurityObserver({directory,now:()=>now,getBot:()=>null,getMembership:()=>membership});
  const {observerId:id}=hub.register("PC");
  const accountId="account01", command="/gpt01", sessionKey="b".repeat(64);
  hub.setAccounts(id,[{id:accountId,alias:"GPT01",command}]);
  hub.recordEmission("owner",{command,memberId:"member001",sentAt:new Date(now).toISOString(),expiresAt:new Date(now+20000).toISOString()});
  hub.events(id,[{id:"event001",accountId,eventType:"sesion_nueva",sessionKey,source:"browser",device:"Computer",
    state:"REQUIERE REVISIÓN",occurredAt:new Date(now).toISOString(),detectedAt:new Date(now+8000).toISOString()}]);
  const snapshot=(advance=15000,version=3,visible=true,delay=0)=>{
    now+=advance;
    hub.setSnapshots(id,[{accountId,closeVersion:version,capturedAt:new Date(now).toISOString(),refreshedAt:new Date(now-delay).toISOString(),
      sessions:[{key:"a".repeat(64),current:true},...(visible?[{key:sessionKey,current:false,device:"Computer"}]:[])]}]);
  };
  snapshot(61000,2);
  const [job]=hub.revocations(id);
  return {hub,id,job,membership,snapshot,now:()=>now};
}

test("reactiva un vencimiento pendiente al actualizar, verifica con otra recarga e ignora informes tardíos",t=>{
  const {hub,id,job,snapshot,now}=expiredFixture(t);
  hub.claimRevocation(id,job.id);
  hub.reportRevocation(id,job.id,"review");
  snapshot(20000,2);
  assert.equal(hub.revocations(id).length,0);
  snapshot();
  const permission=hub.claimRevocation(id,job.id);
  assert.equal(permission.attempt,2);
  assert.equal(hub.recheckRevocation(id,job.id,1).allowed,false);
  assert.equal(hub.recheckRevocation(id,job.id,2).allowed,true);
  hub.reportRevocation(id,job.id,"review",null,1);
  assert.equal(hub.data.revocations[0].state,"executing");
  hub.reportRevocation(id,job.id,"awaiting_confirmation",null,2);
  assert.equal(hub.readRequests(id)[0].notBefore,new Date(now()+1).toISOString());
  snapshot(2000,3,false,3000);
  assert.equal(hub.recheckRevocation(id,job.id,2).allowed,false);
  assert.equal(hub.data.revocations[0].state,"executing");
  snapshot(2000,3,false);
  assert.equal(hub.data.revocations[0].state,"confirmed");
  assert.match(hub.data.notices.at(-1).message,/SESIÓN CERRADA POR VENCIMIENTO/);
});

test("una renovación entre la primera acción y la confirmación invalida la orden",t=>{
  const {hub,id,job,snapshot,membership}=expiredFixture(t);
  hub.reportRevocation(id,job.id,"review","row_unavailable");
  snapshot();
  const permission=hub.claimRevocation(id,job.id);
  assert.equal(permission.attempt,1);
  membership.expired=false;
  assert.equal(hub.recheckRevocation(id,job.id,permission.attempt).allowed,false);
  assert.equal(hub.data.revocations[0].state,"cancelled");
  snapshot(360000);
  assert.equal(hub.revocations(id).length,0);
});

test("un fallo de interfaz por vencimiento no bloquea la orden para siempre ni repite avisos",t=>{
  const {hub,id,job,snapshot}=expiredFixture(t);
  snapshot();
  const alerts=()=>hub.data.notices.filter(n=>n.message.includes("CIERRE POR VENCIMIENTO PENDIENTE")).length;
  for(let i=1;i<=2;i++){
    assert.equal(hub.claimRevocation(id,job.id).attempt,i);
    hub.reportRevocation(id,job.id,"awaiting_confirmation","dialog_unrecognized",i);
    snapshot();
  }
  assert.equal(hub.revocations(id).length,0);
  assert.equal(alerts(),1);
  snapshot(299000);
  assert.equal(hub.revocations(id).length,0);
  snapshot(2000);
  assert.equal(hub.claimRevocation(id,job.id).attempt,3);
  snapshot(15000,3,false);
  assert.equal(hub.data.revocations[0].state,"confirmed");
  assert.equal(alerts(),1);
});

test("el vencimiento del miembro sigue su registro y una renovación cancela el cierre pendiente",t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"gso-expiry-"));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  let now=Math.floor((Date.now()-3600000)/60000)*60000;
  let membership={expired:true,expiryDate:"2000-01-01",revision:"old"};
  const hub=new SecurityObserver({directory,now:()=>now,getBot:()=>null,getMembership:()=>membership});
  const {observerId}=hub.register("PC");hub.setAccounts(observerId,[{id:"account01",alias:"GPT01",command:"/gpt01"}]);
  hub.recordEmission("owner",{command:"/gpt01",memberId:"member01",sentAt:new Date(now).toISOString(),expiresAt:new Date(now+30000).toISOString()});
  const sessionKey="b".repeat(64),current={key:"a".repeat(64),current:true};
  hub.events(observerId,[{id:"event001",accountId:"account01",eventType:"sesion_nueva",sessionKey,source:"browser",state:"REQUIERE REVISIÓN",occurredAt:new Date(now).toISOString(),detectedAt:new Date(now).toISOString()}]);
  const snapshot=(sessions, refreshed=now)=>hub.setSnapshots(observerId,[{accountId:"account01",capturedAt:new Date(now).toISOString(),
    refreshedAt:new Date(refreshed).toISOString(), sessions}]);
  snapshot([current,{key:sessionKey,current:false}]);
  assert.equal(hub.revocations(observerId).length,0,"no cerrar mientras el minuto de origen aún admite más emisiones");
  now+=60000;
  snapshot([current,{key:sessionKey,current:false}]);
  const [job]=hub.revocations(observerId);assert.ok(job);
  membership={expired:false,expiryDate:"2099-01-01",revision:"renewed"};
  assert.equal(hub.claimRevocation(observerId,job.id).allowed,false);
  assert.equal(hub.data.revocations[0].state,"cancelled");
  membership={expired:true,expiryDate:"2000-01-01",revision:"new-expiry"};
  const [next]=hub.revocations(observerId);assert.equal(hub.claimRevocation(observerId,next.id).allowed,true);
  hub.reportRevocation(observerId,next.id,"awaiting_confirmation");
  assert.equal(hub.data.revocations.find(j=>j.id===next.id).state,"executing");
  now+=1000;snapshot([current],now-1000);
  assert.equal(hub.revocations(observerId).length,0);
  assert.equal(hub.data.revocations.find(j=>j.id===next.id).state,"executing","sin recarga no hay confirmación");
  now+=1000;snapshot([current]);
  assert.equal(hub.data.revocations.find(j=>j.id===next.id).state,"confirmed");
  now+=1000;snapshot([current,{key:sessionKey,current:false,ambiguous:true}]);
  assert.equal(hub.revocations(observerId).length,0,"no cerrar una fila indistinguible de otra");
});

test("la asociación a la lista conserva clientes y lee las renovaciones en vivo",t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"gso-membership-"));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const store=new JsonStore(directory);
  store.data.authenticatorAccounts=[{id:"account01",command:"/gpt01",name:"GPT01",service:"ChatGPT Plus",email:"test@example.com"}];
  store.data.authenticatorAccess=[{id:"member01",accountId:"account01",whatsapp:"51911111111",name:"Simulado",updatedAt:"2026-01-01"}];
  store.data.clients=[{id:"client01",whatsapp:"51911111111",name:"Simulado",product:"ChatGPT Plus",expiryDate:"2000-01-01",updatedAt:"old"}];
  assert.equal(store.observerMembership("/gpt01","member01").expired,true);
  store.data.clients[0].expiryDate="2099-01-01";store.data.clients[0].updatedAt="renewed";
  assert.equal(store.observerMembership("/gpt01","member01").expired,false);
  store.data.clients.push({...store.data.clients[0],id:"client02",expiryDate:"2000-01-01"});
  assert.equal(store.observerMembership("/gpt01","member01").expiryDate,null,"no elegir entre dos compras diferentes");
  store.data.authenticatorAccess[0].clientId="client02";
  assert.equal(store.observerMembership("/gpt01","member01").expired,true);
  assert.equal(store.data.clients.length,2);
});

test("otra emisión del mismo minuto invalida la asociación y cancela el cierre antes del claim", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gso-late-emission-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = Math.floor((Date.now() - 3600000) / 60000) * 60000;
  const hub = new SecurityObserver({ directory, now: () => now, getBot: () => null,
    getMembership: () => ({ expired: true, expiryDate: "2000-01-01", revision: "expired" }) });
  const { observerId: id } = hub.register("PC");
  hub.setAccounts(id, [{ id: "account01", alias: "GPT01", command: "/gpt01" }]);
  hub.recordEmission("owner", { command: "/gpt01", memberId: "member001", sentAt: new Date(now).toISOString(), expiresAt: new Date(now + 30000).toISOString() });
  const source = now;
  const event = { id: "event001", accountId: "account01", eventType: "sesion_nueva", sessionKey: "b".repeat(64),
    source: "browser", state: "REQUIERE REVISIÓN", occurredAt: new Date(source).toISOString(), detectedAt: new Date(source + 25000).toISOString() };
  now += 25000;
  hub.events(id, [event]);
  const secondSentAt = source + 20000;
  now += 36000;
  hub.setSnapshots(id, [{ accountId: "account01", capturedAt: new Date(now).toISOString(),
    sessions: [{ key: "a".repeat(64), current: true }, { key: event.sessionKey, current: false }] }]);
  const [job] = hub.revocations(id);
  assert.ok(job);
  hub.recordEmission("owner", { command: "/gpt01", memberId: "member002", sentAt: new Date(secondSentAt).toISOString(), expiresAt: new Date(secondSentAt + 30000).toISOString() });
  assert.equal(hub.data.events[0].match.memberId, null);
  assert.match(hub.data.events[0].correlation, /AMBIGUA/);
  assert.equal(hub.claimRevocation(id, job.id).allowed, false);
  assert.equal(hub.data.revocations[0].state, "cancelled");
  assert.deepEqual(hub.events(id, [event]).accepted, [event.id], "el reintento del evento sigue siendo idempotente");
});

test("la revisión de cierre conserva evidencia de asociación aunque rote el historial de emisiones", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gso-retained-match-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = Math.floor((Date.now() - 40 * 86400000) / 60000) * 60000;
  const hub = new SecurityObserver({ directory, now: () => now, getBot: () => null,
    getMembership: () => ({ expired: true, expiryDate: "2000-01-01", revision: "expired" }) });
  const { observerId: id } = hub.register("PC");
  hub.setAccounts(id, [{ id: "account01", alias: "GPT01", command: "/gpt01" }]);
  hub.recordEmission("owner", { command: "/gpt01", memberId: "member001", sentAt: new Date(now).toISOString(), expiresAt: new Date(now + 30000).toISOString() });
  hub.events(id, [{ id: "event001", accountId: "account01", eventType: "sesion_nueva", sessionKey: "b".repeat(64),
    source: "browser", state: "REQUIERE REVISIÓN", occurredAt: new Date(now).toISOString(), detectedAt: new Date(now).toISOString() }]);
  now += 35 * 86400000;
  hub.recordEmission("owner", { command: "/other", memberId: "member002", sentAt: new Date(now).toISOString(), expiresAt: new Date(now + 30000).toISOString() });
  hub.setSnapshots(id, [{ accountId: "account01", capturedAt: new Date(now).toISOString(),
    sessions: [{ key: "a".repeat(64), current: true }, { key: "b".repeat(64), current: false }] }]);
  assert.equal(hub.data.emissions.length, 1);
  const [job] = hub.revocations(id);
  assert.ok(job);
  assert.equal(hub.claimRevocation(id, job.id).allowed, true);
});
