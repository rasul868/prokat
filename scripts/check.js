const fs=require('node:fs');const path=require('node:path');const cp=require('node:child_process');let count=0;
function walk(dir){for(const e of fs.readdirSync(dir,{withFileTypes:true})){const p=path.join(dir,e.name);if(e.isDirectory())walk(p);else if(p.endsWith('.js')){cp.execFileSync(process.execPath,['--check',p],{stdio:'inherit'});count++;}}}
for(const dir of ['src','public','tests','scripts'])walk(dir);console.log(`Проверено JavaScript-файлов: ${count}`);
