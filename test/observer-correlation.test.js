const test=require('node:test');
const assert=require('node:assert/strict');
const {correlateSession}=require('../src/observer-correlation');
const base={source:'browser',eventType:'sesion_nueva',occurredAt:'2026-12-05T17:02:00Z'};
const account={command:'/gpt01'};
const emission={id:'emission001',command:'/gpt01',memberId:'member001',memberName:'Prueba simulada',sentAt:'2026-12-05T17:01:45.250Z',expiresAt:'2026-12-05T17:02:00Z'};
test('precisión en segundos sin inventar la hora de acceso',()=>{
  const before=correlateSession({...base,occurredAt:'2026-12-05T17:01:00Z'},account,[emission],0);
  assert.equal(before.memberId,'member001');assert.equal(before.timePrecision,'minute');
  assert.equal(before.candidates[0].sentAt,emission.sentAt);
  assert.equal(correlateSession(base,account,[emission],0).label,'SIN EMISIÓN RECIENTE REGISTRADA','el límite de expiración es exclusivo');
  const extended={...emission,expiresAt:'2026-12-05T17:02:01Z'};
  assert.equal(correlateSession(base,account,[extended],0).memberId,'member001');
  const ambiguous=correlateSession(base,account,[extended,{...extended,memberId:'member002'}],0);
  assert.equal(ambiguous.memberId,null);assert.match(ambiguous.label,/AMBIGUA/);
  assert.equal(correlateSession(base,account,[],Date.parse(base.occurredAt)+1000).label,'SIN DATOS SUFICIENTES');
});
