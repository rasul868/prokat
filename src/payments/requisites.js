const {pool}=require('../db');
const DEFAULT_INSTRUCTION='Переведите точную сумму заказа. Проверьте банк и имя получателя перед переводом. После перевода нажмите «Перевод выполнен». Не переводите деньги повторно.';
const empty={phone:'',bank:'',recipient:'',instruction:DEFAULT_INSTRUCTION};
function validate(d){
 const clean=(k,max)=>{if(d[k]!==undefined&&typeof d[k]!=='string')throw Error('Некорректное поле: '+k);const s=(d[k]||'').trim();if(s.length>max)throw Error('Слишком длинное поле: '+k);return s;};
 let phone=clean('phone',40).replace(/[\s()-]/g,'');const bank=clean('bank',100),recipient=clean('recipient',120),instruction=clean('instruction',1500)||DEFAULT_INSTRUCTION;
 if(phone){if(/^8\d{10}$/.test(phone))phone='+7'+phone.slice(1);else if(/^7\d{10}$/.test(phone))phone='+'+phone;if(!/^\+7\d{10}$/.test(phone))throw Error('Укажите телефон в формате +7XXXXXXXXXX');if(!bank||!recipient)throw Error('Для перевода по телефону укажите банк и имя получателя');}
 return {phone,bank,recipient,instruction};
}
async function get(c=pool){return (await c.query('SELECT phone,bank,recipient,instruction FROM manual_payment_settings WHERE id=1')).rows[0]||{...empty};}
async function save(d,c=pool){const p=validate(d);await c.query(`INSERT INTO manual_payment_settings(id,phone,bank,recipient,instruction) VALUES(1,$1,$2,$3,$4) ON CONFLICT(id) DO UPDATE SET phone=EXCLUDED.phone,bank=EXCLUDED.bank,recipient=EXCLUDED.recipient,instruction=EXCLUDED.instruction,updated_at=now()`,[p.phone,p.bank,p.recipient,p.instruction]);return p;}
// Shared transaction lock: settings and claim must not race each other.
async function lock(c){await c.query('SELECT pg_advisory_xact_lock(781905404)');}
async function protect(c,demo){await lock(c);if(demo)return;const r=await c.query("SELECT id FROM bookings WHERE payment_mode='manual' AND status IN ('awaiting_payment','payment_review') LIMIT 1");if(r.rows.length)throw Error('Сначала обработайте заказы, ожидающие оплаты или проверки. Реквизиты нельзя менять во время оплаты.');}
module.exports={get,save,validate,lock,protect,DEFAULT_INSTRUCTION};
