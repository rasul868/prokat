const fs=require('node:fs/promises');
const {pool}=require('./db');
const {config}=require('./config');
const MAX=4*1024*1024;
function mimeOf(buf){if(!Buffer.isBuffer(buf)||buf.length<12||buf.length>MAX)return null;if(buf.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';if(buf[0]===255&&buf[1]===216&&buf[2]===255)return 'image/jpeg';return null;}
async function save(buf,mime,c=pool){if(mimeOf(buf)!==mime||!mime)throw Object.assign(Error('Неверный формат или размер QR (PNG/JPEG до 4 МБ)'),{status:400});await c.query(`INSERT INTO payment_qr(id,image,mime) VALUES(1,$1,$2) ON CONFLICT(id) DO UPDATE SET image=EXCLUDED.image,mime=EXCLUDED.mime,updated_at=now()`,[buf,mime]);}
async function get(c=pool){return (await c.query('SELECT image,mime,updated_at FROM payment_qr WHERE id=1')).rows[0];}
async function revision(){return (await pool.query('SELECT updated_at FROM payment_qr WHERE id=1')).rows[0]?.updated_at||null;}
async function exists(c=pool){return (await c.query('SELECT 1 FROM payment_qr WHERE id=1')).rowCount>0;}
async function migrate(){if(await exists())return;try{const stat=await fs.stat(config.qrPath);if(!stat.isFile()||stat.size>MAX)return;const buf=await fs.readFile(config.qrPath),mime=mimeOf(buf);if(mime){await pool.query('INSERT INTO payment_qr(id,image,mime) VALUES(1,$1,$2) ON CONFLICT DO NOTHING',[buf,mime]);console.log('QR перенесён из файла в PostgreSQL.');}}catch(e){if(e.code!=='ENOENT')throw e;}}
module.exports={save,get,exists,revision,migrate,mimeOf};
