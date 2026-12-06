"use strict";
const fs=require("node:fs");
const path=require("node:path");

function backupBeforeObserver(root, accounts) {
  const destination=path.join(root,"backups","pre-security-observer-v1");
  if (fs.existsSync(path.join(destination,"complete.json"))) return;
  fs.mkdirSync(destination,{recursive:true});
  const files=[];
  for (const user of accounts.list().filter(u=>u.role!=="dicloak")) {
    const source=path.join(accounts.directory(user),"jadrixservs-v4.json");
    if (!fs.existsSync(source)) continue;
    const filename=`clients-${user.id}.json`;
    if (!fs.existsSync(path.join(destination,filename))) fs.copyFileSync(source,path.join(destination,filename),fs.constants.COPYFILE_EXCL);
    files.push(filename);
  }
  const accountFile=path.join(root,"accounts.json");
  if (fs.existsSync(accountFile) && !fs.existsSync(path.join(destination,"accounts.json"))) fs.copyFileSync(accountFile,path.join(destination,"accounts.json"),fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(path.join(destination,"complete.json"),JSON.stringify({createdAt:new Date().toISOString(),files}),{mode:0o600});
}

module.exports={backupBeforeObserver};
