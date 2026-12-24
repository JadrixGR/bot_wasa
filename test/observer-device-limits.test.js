"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { JsonStore } = require("../src/store");
const { ObserverTenants } = require("../src/observer-tenants");
const { SecurityObserver } = require("../src/security-observer");

const phone = "51911111111";
const otherPhone = "51922222222";
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"quota-test-"));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const users = [{id:"owner"}, {id:"login"}, {id:"billing", role:"dicloak"}];
  const stores = {};
  for (const id of ["owner","login"]) {
    const store = stores[id] = new JsonStore(path.join(root,id));
    store.data.authenticatorAccounts = [1,3].map(n=>({
      id:"account0"+n, command:"/gpt"+n, name:"GPT "+n, service:"ChatGPT Plus", email:"example"+n+"@example.com"
    }));
  }
  const bridge = new ObserverTenants({listUsers:()=>users, getStore:user=>stores[user.id]});
  const create = (owner,n,whatsapp,extra={}) => stores[owner].createAuthenticatorAccess("account0"+n,
    {whatsapp,name:"Prueba",...extra});
  const first = create("owner",3,"911111111");
  const second = create("login",1,phone);
  const other = create("login",3,otherPhone);
  const input = (owner,n,entry) => bridge.input(owner, {command:"/gpt"+n, memberId:entry.id,
    whatsappPhone:entry.whatsappPhone,whatsappUsername:entry.whatsappUsername,maxSessions:entry.maxSessions});
  const one = ()=>input("owner",3,first), two = ()=>input("login",1,second);
  let now = Math.floor((Date.now()-3600000)/60000)*60000;
  const hub = new SecurityObserver({directory:root,now:()=>now,getBot:()=>null,getMembership:(...args)=>bridge.membership(...args)});
  const {observerId:id} = hub.register("PC");
  hub.setAccounts(id,[1,3].map(n=>({id:"observed"+n,alias:"GPT"+n,command:"/gpt"+n})));
  const rows = {1:[],3:[]};
  const snapshot = n => hub.setSnapshots(id,[{accountId:"observed"+n,capturedAt:new Date(now).toISOString(),
    refreshedAt:new Date(now).toISOString(),sessions:[{key:"a".repeat(64),current:true},...rows[n]]}]);
  now+=60000;
  snapshot(1); snapshot(3);
  const reserve = request=>hub.reserveSession("owner",request);
  const login = (request,n,letter) => {
    const grant=reserve(request);
    assert.equal(grant.allowed,true);
    const sentAt=new Date(now).toISOString();
    hub.recordEmission("owner",{...request,grantId:grant.grantId,sentAt,expiresAt:new Date(now+30000).toISOString()});
    now+=1000;
    const key=letter.repeat(64);
    hub.events(id,[{id:"event000"+letter,accountId:"observed"+n,eventType:"sesion_nueva",source:"browser",
      state:"REQUIERE REVISIÓN",sessionKey:key,occurredAt:sentAt,detectedAt:new Date(now).toISOString()}]);
    rows[n].push({current:false,key});
    snapshot(n);
    now+=59000;
  };
  return {hub,root,stores,bridge,create,first,second,other,one,two,input,reserve,login,rows,snapshot};
}

test("un cupo por WhatsApp cubre todos los comandos y ambas tiendas sin compartir permisos",t=>{
  const s=fixture(t);
  assert.equal(s.two().maxSessions,1);
  const pending=s.reserve(s.one());
  assert.equal(s.reserve(s.two()).reason,"awaiting_session_read");
  s.hub.releaseSession(pending.grantId);
  s.login(s.one(),3,"b");
  assert.equal(s.reserve(s.two()).reason,"session_limit");
  assert.equal(s.reserve(s.input("login",3,s.other)).allowed,true);
  assert.equal(s.stores.login.findAuthenticatorAccess("account03",phone),null);
  assert.equal(s.stores.owner.findAuthenticatorAccess("account01",phone),null);
  s.rows[3].pop(); s.snapshot(3);
  assert.equal(s.reserve(s.two()).allowed,true);
});

for (const split of [false,true]) test(split ? "dos cupos repartidos entre /gpt3 y /gpt1" : "dos cupos en /gpt3",t=>{
  const s=fixture(t);
  const client = s.stores.owner.createClient({whatsapp:phone,name:"Prueba",product:"ChatGPT Plus",
    startDate:"2025-03-01",expiryDate:"2099-03-31",maxSessions:2});
  assert.equal(s.two().maxSessions,2);
  s.login(s.one(),3,"b");
  s.login(split?s.two():s.one(),split?1:3,"c");
  assert.equal(s.reserve(s.one()).reason,"session_limit");
  assert.equal(s.reserve(s.two()).reason,"session_limit");
  s.rows[3].shift(); s.snapshot(3);
  s.stores.owner.updateClient(client.id,{notes:"Conservar límite"});
  assert.equal(s.two().maxSessions,2);
  const next=s.reserve(s.two());
  assert.equal(next.allowed,true);
  s.hub.releaseSession(next.grantId);
  s.stores.login.updateAuthenticatorAccess(s.second.id,{maxSessions:1});
  assert.equal(s.one().maxSessions,1);
  assert.equal(s.reserve(s.one()).reason,"session_limit");
  assert.deepEqual(s.hub.data.revocations,[]);
});

test("conserva el mayor límite anterior sin sumarlo y permite reducirlo y reiniciar",t=>{
  const s=fixture(t);
  s.stores.owner.data.authenticatorAccess[0].maxSessions=2;
  s.stores.login.data.authenticatorAccess[0].maxSessions=3;
  assert.equal(s.one().maxSessions,3);
  assert.equal(s.two().maxSessions,3);
  s.stores.owner.updateAuthenticatorAccess(s.first.id,{maxSessions:1});
  s.stores.owner=new JsonStore(path.join(s.root,"owner"));
  assert.equal(s.two().maxSessions,1);
  for (const value of [0,21,1.5,"sin límite"]) assert.throws(()=>
    s.stores.owner.updateAuthenticatorAccess(s.first.id,{maxSessions:value}),/entero/);
  assert.equal(s.two().maxSessions,1);
});

test("la tienda conserva sus vencimientos y no se mezclan teléfonos distintos con igual alias",t=>{
  const s=fixture(t);
  s.stores.owner.updateAuthenticatorAccess(s.first.id,{whatsappUsername:"@alias",expiresAt:"2000-01-01",maxSessions:2});
  s.stores.login.updateAuthenticatorAccess(s.other.id,{whatsappUsername:"@alias"});
  assert.equal(s.bridge.deviceIndex("login")(s.other).limit,1);
  assert.equal(s.bridge.deviceIndex("owner")("@alias").limit,2);
  assert.equal(s.reserve(s.one()).allowed,false);
  assert.equal(s.reserve(s.two()).allowed,true);
  assert.equal(s.two().maxSessions,2);
  assert.notEqual(s.one().memberId,s.two().memberId);
});
