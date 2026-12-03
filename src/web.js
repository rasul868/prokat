const express=require('express');
const path=require('node:path');
const {config}=require('./config');
const {pool,tx}=require('./db');
const store=require('./store');
const {verifyInitData,safeEqual}=require('./auth');
const {dates,availableTimes,interval,price}=require('./domain');
const payment=require('./payments');
const adm=require('./admin');
const qr=require('./qr');
const requisites=require('./payments/requisites');
const channel=require('./channel');
const yookassa=require('./payments/yookassa');
const root=path.join(__dirname,'..','public');
const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const fail=(msg,status=400)=>Object.assign(Error(msg),{status});
const idOk=x=>/^\d{1,18}$/.test(String(x||''));
function admin(req,res,next){const h=req.get('authorization')||'';let user='',pass='';try{if(h.startsWith('Basic ')){const x=Buffer.from(h.slice(6),'base64').toString();const i=x.indexOf(':');if(i>=0){user=x.slice(0,i);pass=x.slice(i+1);}}}catch{}if(!safeEqual(user,config.adminUser)||!safeEqual(pass,config.adminPassword)){res.set('WWW-Authenticate','Basic realm="Arkhyz CRM", charset="UTF-8"');return res.status(401).send('Требуется авторизация');}if(!['GET','HEAD'].includes(req.method)&&req.get('x-admin-action')!=='1')return res.status(403).json({error:'Запрос отклонён'});next();}
function preview(req){return config.demo&&config.localPreview&&['localhost','127.0.0.1','[::1]'].includes(req.hostname)&&['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)&&!req.get('x-forwarded-for')&&!req.get('cf-connecting-ip');}
const tourist=wrap(async(req,res,next)=>{try{const raw=req.get('x-telegram-init-data');const u=!raw&&preview(req)?{id:999000000001,first_name:'Локальный тест'}:verifyInitData(raw,config.token);await store.upsertUser(u);req.customer=String(u.id);next();}catch(e){next(fail(e.message,401));}});
const publicBooking=b=>({id:b.id,service_name:b.service_name,role:b.role,starts_at:b.starts_at,ends_at:b.ends_at,quantity:b.quantity,details:b.details,amount:b.amount,status:b.status,worker_name:b.worker_name,worker_id:['confirmed','completed'].includes(b.status)?b.worker_id:null,worker_username:['confirmed','completed'].includes(b.status)?b.worker_username:null,deadline:b.deadline,payment_mode:b.payment_mode,checkout_status:b.checkout_status,refunded_minor:b.refunded_minor});
function createWeb(){const app=express();app.disable('x-powered-by');app.use((req,res,next)=>{res.set('X-Content-Type-Options','nosniff');res.set('Referrer-Policy','no-referrer');if(req.path.startsWith('/api')||req.path.startsWith('/admin'))res.set('Cache-Control','no-store');next();});app.use((req,res,next)=>['/api/admin/payment/qr','/api/admin/channel/posts'].includes(req.path)?next():express.json({limit:'32kb'})(req,res,next));app.get('/health',(req,res)=>res.json({ok:true}));app.get('/',(req,res)=>res.redirect('/mini/'));app.use('/mini',express.static(path.join(root,'mini')));app.use('/admin',admin,express.static(path.join(root,'admin')));
 app.use('/api/mini',tourist);
 app.get('/api/mini/catalog',wrap(async(req,res)=>res.json({services:await store.services(),dates:dates(),demo:config.demo,preview:preview(req),support:config.support,botUsername:config.actualBotUsername||null})));
 app.get('/api/mini/live',wrap(async(req,res)=>{res.set({'Content-Type':'text/event-stream','Cache-Control':'no-cache, no-transform','X-Accel-Buffering':'no'});res.flushHeaders();let last='',busy=false,closed=false;const tick=async()=>{if(busy||closed)return;busy=true;try{const json=JSON.stringify((await store.userBookings(req.customer)).map(publicBooking));if(json!==last){last=json;res.write('data: '+json+'\n\n');}else res.write(': ping\n\n');}catch(e){res.end();}finally{busy=false;}};const timer=setInterval(tick,2500);res.on('close',()=>{closed=true;clearInterval(timer);});void tick();}));
 app.get('/api/mini/orders',wrap(async(req,res)=>res.json((await store.userBookings(req.customer)).map(publicBooking))));
 app.post('/api/mini/orders',wrap(async(req,res)=>{const d=req.body||{};if(typeof d.service!=='string'||!dates().includes(d.date)||!Number.isInteger(d.duration)||!Number.isInteger(d.quantity)||!Number.isInteger(d.amount)||typeof d.key!=='string'||! /^[a-zA-Z0-9-]{16,80}$/.test(d.key))throw fail('Проверьте параметры заказа');const s=await store.service(d.service);if(!s)throw fail('Услуга недоступна');const rent=s.role==='rental';if(!(rent?[1,2,3,4,5,6,7]:[1,2,3]).includes(d.duration)||d.quantity<1||d.quantity>4)throw fail('Некорректная длительность или количество');if(!availableTimes(d.date,rent?1:d.duration).includes(d.time))throw fail('Выберите доступное время');if(rent){if(!Number.isInteger(d.height)||d.height<80||d.height>220||!Number.isInteger(d.shoe)||d.shoe<25||d.shoe>52)throw fail('Укажите рост и размер обуви');d.details=`Рост: ${d.height} см; обувь: ${d.shoe}`;}else{if(!['Новичок','Средний','Продвинутый','Дети'].includes(d.level))throw fail('Выберите уровень');d.details=`Уровень: ${d.level}`;}if(price(d.level==='Дети'?s.child_price:s.unit_price,d.duration,d.quantity,s.role)!==d.amount)throw fail('Цена изменилась, обновите страницу');d.key=`${req.customer}:${d.key}`;res.status(201).json(publicBooking(await store.createBooking(req.customer,d)));}));
 app.get('/api/mini/orders/:id/payment',wrap(async(req,res)=>{if(!idOk(req.params.id))throw fail('Заказ не найден',404);const b=await store.booking(req.params.id);if(!b||String(b.customer_id)!==req.customer||b.status!=='awaiting_payment'||+new Date(b.deadline)<=Date.now())throw fail('Оплата недоступна',404);if(b.payment_mode!=='manual')return res.json({mode:b.payment_mode});if(config.demo)return res.json({demo:true,qr:false});const [r,hasQr]=await Promise.all([requisites.get(),qr.exists()]);if(!hasQr&&!r.phone)throw fail('Реквизиты ещё не настроены. Обратитесь к администратору.');res.json({...r,qr:hasQr,demo:false});}));
 app.get('/api/mini/orders/:id/qr',wrap(async(req,res)=>{if(!idOk(req.params.id))throw fail('Заказ не найден',404);const b=await store.booking(req.params.id);if(!b||String(b.customer_id)!==req.customer||b.payment_mode!=='manual'||b.status!=='awaiting_payment'||+new Date(b.deadline)<=Date.now()||config.demo||!await payment.ready())throw fail('QR недоступен',404);const image=await qr.get();if(!image)throw fail('QR недоступен',404);res.type(image.mime).send(image.image); }));
 app.post('/api/mini/orders/:id/checkout',wrap(async(req,res)=>{
  if(!idOk(req.params.id))throw fail('Заказ не найден',404);
  res.json(await yookassa.startCheckout(req.params.id,req.customer));
 }));
 app.post('/api/mini/orders/:id/:action',wrap(async(req,res)=>{const {id,action}=req.params;if(!idOk(id)||!['paid','cancel'].includes(action))throw fail('Действие недоступно');const b=action==='paid'?await store.report(id,req.customer):await store.transition(id,`tg:${req.customer}`,'cancel');res.json(publicBooking(b));}));
 app.use('/api/admin',admin);
 channel.routes(app,wrap);
 yookassa.routes(app,wrap);
 app.get('/api/admin/dashboard',wrap(async(req,res)=>{
  const order=idOk(req.query.order)?req.query.order:null;
  const [bookings,workers,services,stats,errors]=await Promise.all([
   store.rows(pool,`SELECT b.*,u.name customer_name,u.username customer_username,p.status payment_status,
     f.net_minor,f.payout_minor,f.commission_minor,f.paid_minor,y.id yookassa_id
    FROM bookings b JOIN users u ON u.telegram_id=b.customer_id JOIN booking_finance f ON f.id=b.id
    LEFT JOIN payments p ON p.booking_id=b.id
    LEFT JOIN LATERAL (SELECT id FROM yookassa_payments WHERE booking_id=b.id ORDER BY created_at DESC LIMIT 1) y ON true
    WHERE b.deleted_at IS NULL OR b.status IN ('payment_review','refund_review') OR b.id=$1
    ORDER BY (b.id IS NOT DISTINCT FROM $1) DESC,b.created_at DESC LIMIT 300`,[order]),
   store.rows(pool,"SELECT * FROM workers WHERE role='instructor' AND deleted_at IS NULL ORDER BY registration_status DESC,name"),
   store.rows(pool,"SELECT * FROM services WHERE role='instructor' ORDER BY id"),
   store.one(pool,`SELECT COUNT(*) FILTER(WHERE b.deleted_at IS NULL) total,
    COUNT(*) FILTER(WHERE f.status IN ('payment_review','refund_review')) review,
    COALESCE(SUM(f.net_minor) FILTER(WHERE f.status IN ('confirmed','completed')),0)/100.0 revenue,
    COALESCE(SUM(f.commission_minor) FILTER(WHERE f.status='completed'),0)/100.0 commission,
    COALESCE(SUM(f.payout_minor) FILTER(WHERE f.status='completed' AND f.paid_out_at IS NULL),0)/100.0 due,
    COALESCE(SUM(GREATEST(0,f.paid_minor-f.payout_minor)) FILTER(WHERE f.paid_out_at IS NOT NULL),0)/100.0 overpaid,
    COALESCE(SUM(f.refunded_minor),0)/100.0 refunded
    FROM booking_finance f JOIN bookings b ON b.id=f.id WHERE f.payment_mode<>'test'`),
   store.rows(pool,`SELECT id,booking_id,kind,attempts,last_error FROM outbox WHERE sent_at IS NULL AND last_error IS NOT NULL ORDER BY id DESC LIMIT 20`)
  ]);
  res.json({bookings,workers,services,stats,errors,payment:await adm.settings(),demo:config.demo,group:!!config.instructorGroup});
 }));
 app.post('/api/admin/orders/:id/:action',wrap(async(req,res)=>{if(!idOk(req.params.id))throw fail('Заказ не найден');if(req.params.action==='delete'){await adm.deleteOrder(req.params.id);return res.json({ok:true});}res.json(await store.transition(req.params.id,'admin',req.params.action));}));
 app.post('/api/admin/workers',wrap(async(req,res)=>{await adm.saveWorker(req.body||{});res.json({ok:true});}));
 app.post('/api/admin/workers/:id/delete',wrap(async(req,res)=>{if(!idOk(req.params.id))throw fail('Неверный ID');await adm.deleteWorker(req.params.id);res.json({ok:true});}));
 app.post('/api/admin/payment/qr',express.json({limit:'6mb'}),wrap(async(req,res)=>{await adm.uploadQr(req.body||{});res.json({ok:true});}));
 app.get('/api/admin/payment/qr',wrap(async(req,res)=>{const image=await qr.get();if(!image)throw fail('QR не загружен',404);res.type(image.mime).send(image.image);}));
 app.post('/api/admin/payment/requisites',wrap(async(req,res)=>{const r=await tx(async c=>{await requisites.protect(c,config.demo);return requisites.save(req.body||{},c);});res.json({ok:true,requisites:r});}));
 app.post('/api/admin/payment/mode',wrap(async(req,res)=>res.json(await yookassa.setMode(req.body?.mode))));
 app.post('/api/admin/services/:id',wrap(async(req,res)=>{const s=req.body||{};if(!adm.validPrice(s.unit_price)||!adm.validPrice(s.child_price)||typeof s.active!=='boolean')throw fail('Проверьте цену');await tx(async c=>{const r=await c.query('UPDATE services SET unit_price=$2,active=$3,child_price=$4 WHERE id=$1 AND role=\'instructor\'',[req.params.id,s.unit_price,s.active,s.child_price]);if(!r.rowCount)throw fail('Услуга не найдена',404);await store.audit(c,null,'admin',`service_saved:${req.params.id}`);});res.json({ok:true});}));
 app.use((err,req,res,next)=>{
  if(res.headersSent)return next(err);
  if(err.paymentError)return res.status(err.status).json({error:err.message});
  const internal=!!err.code||err.status>=500;
  if(internal)console.error('HTTP: внутренняя ошибка',err.code||err.name);
  res.status(internal?500:err.status||400).json({error:internal?'Ошибка сервера. Проверьте журнал.':err.message||'Ошибка'});
 });return app;}
module.exports={createWeb};
