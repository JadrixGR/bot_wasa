"use strict";
const statusLine = document.querySelector("#repairStatus"), options = document.querySelector("#repairOptions");
async function request(route, body) {
  const response = await fetch("/api/observer/" + route, { method:body ? "POST":"GET", credentials:"same-origin",
    headers:{"Content-Type":"application/json"}, ...(body ? {body:JSON.stringify(body)}:{}) });
  const data = await response.json();
  if (!response.ok) throw new Error(response.status === 401 || response.status === 403
    ? "Inicia sesión con la cuenta propietaria en el panel y vuelve a esta página." : data.error || "No se pudo completar la revisión.");
  return data;
}
async function load() {
  try {
    const observers = (await request("status")).filter(o=>!o.revoked);
    const identities = o => JSON.stringify(o.accounts.map(a=>[a.id,a.command,a.service.trim().toLowerCase()]).sort((a,b)=>a[0].localeCompare(b[0])));
    let count=0;
    for (const source of observers) for (const target of observers) {
      if (!source.accounts.length || Date.parse(source.createdAt)>=Date.parse(target.createdAt) || identities(source)!==identities(target) || target.state!=="CONECTADO") continue;
      const plan=await request("repair-registration",{sourceId:source.id,targetId:target.id});
      count++;
      const row=document.createElement("section"), info=document.createElement("p"), button=document.createElement("button");
      info.textContent=`${target.name}: ${plan.accounts} cuentas. Conservar ${plan.events} eventos y ${plan.grants} registros de acceso de la vinculación anterior.`;
      button.textContent="Reparar vinculación";
      button.className="button primary";
      button.addEventListener("click",async()=>{
        button.disabled=true;statusLine.textContent="Conservando historial y reparando la vinculación…";
        try { await request("repair-registration",plan); statusLine.textContent="Vinculación reparada. Se conservaron las asociaciones y los límites de los miembros."; row.remove(); }
        catch(error) { statusLine.textContent=error.message;button.disabled=false; }
      });
      row.append(info,button);options.append(row);
    }
    statusLine.textContent=count ? "Se encontró una vinculación repetida de esta misma instalación." : "No hay vinculaciones repetidas que reparar.";
  } catch(error) {statusLine.textContent=error.message;}
}
load();
