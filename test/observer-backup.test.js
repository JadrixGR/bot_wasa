"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {backupBeforeObserver}=require("../src/observer-backup");
test("crea una copia inicial de clientes y conserva la primera copia al reiniciar",t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"gso-backup-"));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const source=path.join(directory,"jadrixservs-v4.json");fs.writeFileSync(source,'{"clients":[{"id":"cliente-existente"}]}');
  const accounts={list:()=>[{id:"owner",role:"admin"}],directory:()=>directory};
  backupBeforeObserver(directory,accounts);
  const copy=path.join(directory,"backups","pre-security-observer-v1","clients-owner.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(copy)),JSON.parse(fs.readFileSync(source)));
  fs.writeFileSync(source,'{"clients":[{"id":"cliente-existente"},{"id":"nuevo"}]}');backupBeforeObserver(directory,accounts);
  assert.equal(JSON.parse(fs.readFileSync(copy)).clients.length,1);
  assert.equal(JSON.parse(fs.readFileSync(source)).clients.length,2);
});
