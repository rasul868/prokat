const {test} = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID, createHmac} = require('node:crypto');
const {once} = require('node:events');
const {Pool} = require('pg');

const database = process.env.YOOKASSA_TEST_DATABASE_URL;

function provider() {
  const payments = new Map(), refunds = new Map(), requests = new Map();
  let outage = false;
  return {
    payments, refunds,
    set unavailable(value) { outage = value; },
    lastPayment(booking) { return [...payments.values()].findLast(p => p.metadata.arkhyz_booking_id === booking); },
    succeed(p) {
      Object.assign(p, {status:'succeeded', paid:true, refundable:true, captured_at:new Date().toISOString()});
    },
    async fetch(input, options) {
      const url = new URL(input);
      assert.equal(url.origin, 'https://api.yookassa.ru');
      const [shop, key] = Buffer.from(options.headers.Authorization.slice(6),'base64').toString().split(':');
      const testStore = key.startsWith('test_');
      const response = (data, status=200) => ({ok:status<300,status,json:async()=>structuredClone(data)});
      if (outage) return response({code:'internal_error'}, 500);
      const path = url.pathname;
      if (path === '/v3/me') return response({account_id:shop,test:testStore,status:'enabled'});
      const isRefund = path.includes('refunds');
      const collection = isRefund ? refunds : payments;
      const entity = path.split('/')[3];
      if (entity) {
        const row = collection.get(entity);
        if (!row || row.recipient?.account_id && row.recipient.account_id !== shop
            || isRefund && payments.get(row.payment_id).recipient.account_id !== shop) return response({code:'not_found'},404);
        return response(row);
      }
      if (options.method === 'GET') return response({items:[...collection.values()].filter(r =>
        isRefund ? r.payment_id === url.searchParams.get('payment_id') : r.recipient.account_id === shop)});
      const idempotence = options.headers['Idempotence-Key'];
      if (requests.has(idempotence)) return response(collection.get(requests.get(idempotence)));
      const body = JSON.parse(options.body), id = randomUUID();
      const p = isRefund
        ? {...body,id,status:'succeeded'}
        : {...body,id,status:'pending',paid:false,refundable:false,test:testStore,recipient:{account_id:shop},
          confirmation:{confirmation_url:'https://yookassa.ru/checkout/'+id}};
      requests.set(idempotence, id);
      collection.set(id, p);
      return response(p);
    }
  };
}

function auth(customer, token) {
  const values = new URLSearchParams({auth_date:Math.floor(Date.now()/1000),user:JSON.stringify({id:customer,first_name:'Tourist '+customer})});
  const secret = createHmac('sha256','WebAppData').update(token).digest();
  values.set('hash', createHmac('sha256', secret).update([...values].map(([key,value])=>key+'='+value).join('\n')).digest('hex'));
  return {'X-Telegram-Init-Data':values.toString()};
}

test('checkout, recovery, verified webhooks, refunds and manual transfers against PostgreSQL', {skip:!database, timeout:30000}, async t => {
  const url = new URL(database);
  assert.ok(['localhost','127.0.0.1','[::1]'].includes(url.hostname), 'Use a local PostgreSQL test database');
  const schema = 'yookassa_test_'+randomUUID().replaceAll('-','');
  const bootstrap = new Pool({connectionString:url.href});
  await bootstrap.query('CREATE SCHEMA '+schema);
  url.searchParams.set('options','-c search_path='+schema);
  process.env.DATABASE_URL=url.href;
  Object.assign(process.env,{BOT_TOKEN:'fixture-token',ADMIN_USER:'admin',ADMIN_PASSWORD:'fixture-password',
    PUBLIC_URL:'https://test.example',PAYMENT_API_PROVIDER:'yookassa',INSTRUCTOR_GROUP_ID:'-100111',
    ADMIN_TELEGRAM_IDS:'1001,1002',PAYMENT_YOOKASSA_TEST_SHOP_ID:'1554031',PAYMENT_YOOKASSA_TEST_KEY:'test_fixture',
    PAYMENT_YOOKASSA_LIVE_SHOP_ID:'2468',PAYMENT_YOOKASSA_LIVE_KEY:'live_fixture',PAYMENT_YOOKASSA_LIVE_ENABLED:'false',
    PAYMENT_YOOKASSA_TEST_TELEGRAM_IDS:'777', DEMO_MODE:'false'});
  const {config} = require('../src/config');
  const {pool,init} = require('../src/db');
  const store = require('../src/store');
  const yookassa = require('../src/payments/yookassa');
  let server, stop;
  const nativeFetch = globalThis.fetch;
  t.after(async()=>{
    stop?.();
    globalThis.fetch=nativeFetch;
    if(server) { server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
    await pool.end();
    await bootstrap.query('DROP SCHEMA '+schema+' CASCADE');
    await bootstrap.end();
  });
  const bank=provider();
  globalThis.fetch=bank.fetch;
  await init();
  await pool.query(`INSERT INTO workers(telegram_id,name,username,role,commission_type,commission_value,ski_price,ski_child_price)
    VALUES(112,'Instructor','demo_instructor','instructor','percent',20,4200,2500),
      (113,'Other instructor','other_instructor','instructor','percent',15,3000,2000)`);
  const serverStart=async()=>{
    server=require('../src/web').createWeb().listen(0,'127.0.0.1');
    await once(server,'listening');
  };
  await serverStart();
  const admin={Authorization:'Basic '+Buffer.from('admin:fixture-password').toString('base64'),'X-Admin-Action':'1'};
  async function req(path, headers={}, body, expected=200) {
    const r=await nativeFetch('http://127.0.0.1:'+server.address().port+path,
      {headers:{...headers,'Content-Type':'application/json'},method:body===undefined?'GET':'POST',body:JSON.stringify(body)});
    const text=await r.text();
    assert.equal(r.status,expected,text);
    try { return JSON.parse(text); } catch { return text; }
  }
  const as=id=>auth(id,config.token);
  const checkout=(b,id,expected=200)=>req('/api/mini/orders/'+b.id+'/checkout',as(id),{amount:1},expected);
  const adminPath='/api/admin/yookassa';
  const mode=(m,expected=200)=>req('/api/admin/payment/mode',admin,{mode:m},expected);
  const day=require('../src/domain').dates()[1];
  async function order(customer,time,level='Дети') {
    return req('/api/mini/orders',as(customer),{service:'ski',date:day,time,quantity:1,duration:1,
      level,amount:3000,key:randomUUID()},201);
  }
  const hook=(m,event,p)=>req(yookassa.webhookPath(m),{},{type:'notification',event,object:p});
  const payRow=b=>store.one(pool,'SELECT * FROM yookassa_payments WHERE booking_id=$1 ORDER BY created_at DESC LIMIT 1',[b.id]);
  const stats=async()=>(await req('/api/admin/dashboard',admin)).stats;

  await req('/api/admin/payment/requisites',admin,{phone:'+7 999 123-45-67',bank:'Fixture',recipient:'Receiver'});
  const manual=await order(778,'11:00');
  await store.claim(manual.id,'112','-100111');
  await init();
  assert.equal((await req('/api/mini/orders/'+manual.id+'/payment',as(778))).phone,'+79991234567');
  await mode('live',400);
  await mode('test');
  assert.equal((await order(779,'11:00')).payment_mode,'manual');
  const sandbox=await req(adminPath+'/create',admin,{id:randomUUID(),amount:'10.50'});
  assert.equal(sandbox.booking_id,null);
  assert.equal(sandbox.mode,'test');
  assert.equal(Number((await stats()).revenue),0);

  config.demo=true;
  const isolated=await order(777,'11:00');
  assert.equal(isolated.payment_mode,'test');
  await store.claim(isolated.id,'112','-100111');
  const initial=await checkout(isolated,777);
  assert.match(initial.url,/^https:\/\/yookassa\.ru/);
  const testPayment=bank.lastPayment(isolated.id);
  bank.succeed(testPayment);
  await hook('test','payment.succeeded',testPayment);
  assert.equal((await store.booking(isolated.id)).status,'confirmed');
  assert.equal(Number((await stats()).revenue),0);
  config.demo=false;
  await req('/api/mini/orders/'+manual.id+'/paid',as(778),{});
  await req('/api/admin/orders/'+manual.id+'/confirm',admin,{});
  assert.equal((await store.booking(manual.id)).status,'confirmed');

  config.yookassa.liveEnabled=true;
  config.yookassa.live.key='test_fixture';
  await mode('live',400);
  config.yookassa.live.key='live_fixture';
  await mode('live');
  const booking=await order(780,'12:00');
  const claims=await Promise.allSettled([store.claim(booking.id,'112','-100111'),store.claim(booking.id,'113','-100111')]);
  assert.equal(claims.filter(result=>result.status==='fulfilled').length,1);
  const claimed=await store.booking(booking.id);
  await checkout(booking,781,409);
  await req('/api/mini/orders/'+booking.id+'/qr',as(780),undefined,404);
  await req('/api/mini/orders/'+booking.id+'/paid',as(780),{},400);
  await req(adminPath+'/check',{}, {mode:'live'},401);
  await req(adminPath+'/check',{Authorization:admin.Authorization},{mode:'live'},403);

  bank.unavailable=true;
  await checkout(booking,780,503);
  assert.match((await payRow(booking)).last_error,/HTTP 500/);
  bank.unavailable=false;
  const results=await Promise.all([checkout(booking,780),checkout(booking,780)]);
  assert.equal(results[0].url,results[1].url);
  assert.equal([...bank.payments.values()].filter(p=>p.metadata.arkhyz_booking_id===booking.id).length,1);
  const livePayment=bank.lastPayment(booking.id);
  const original=livePayment.amount.value;
  assert.equal(original,claimed.amount+'.00');
  await hook('live','payment.succeeded',{...livePayment,status:'succeeded'});
  assert.equal((await store.booking(booking.id)).status,'awaiting_payment');
  bank.succeed(livePayment);
  livePayment.amount.value='1.00';
  await hook('live','payment.succeeded',livePayment);
  assert.equal((await store.booking(booking.id)).status,'awaiting_payment');
  livePayment.amount.value=original;
  await Promise.all([hook('live','payment.succeeded',livePayment),hook('live','payment.succeeded',livePayment)]);
  assert.equal((await store.booking(booking.id)).status,'confirmed');
  const p=await payRow(booking);
  const log=await req(adminPath+'/'+p.id,admin);
  assert.equal(log.events.filter(e=>e.kind==='webhook:payment.succeeded').length,1);
  assert.equal(log.events.filter(e=>e.kind==='payment.succeeded').length,1);

  const partial={id:randomUUID(),amount:'125.50',reason:'Partial refund fixture',confirm:true};
  await req(adminPath+'/'+p.id+'/refund',{},partial,401);
  await Promise.all([req(adminPath+'/'+p.id+'/refund',admin,partial),req(adminPath+'/'+p.id+'/refund',admin,partial)]);
  assert.equal(bank.refunds.size,1);
  const refund=[...bank.refunds.values()][0];
  await hook('live','refund.succeeded',refund);
  await hook('live','refund.succeeded',refund);
  const finances=await store.one(pool,'SELECT * FROM booking_finance WHERE id=$1',[booking.id]);
  assert.equal(Number(finances.refunded_minor),12550);
  assert.equal(Number(finances.net_minor),claimed.amount*100-12550);
  assert.equal(Number(finances.payout_minor)+Number(finances.commission_minor),Number(finances.net_minor));
  assert.equal(Number((await stats()).revenue),Number(finances.net_minor)/100+2500);
  const remaining=(Number(finances.net_minor)/100).toFixed(2);
  await req(adminPath+'/'+p.id+'/refund',admin,{...partial,id:randomUUID(),amount:remaining});
  assert.equal((await store.booking(booking.id)).status,'refunded');
  await req(adminPath+'/'+p.id+'/refund',admin,{...partial,id:randomUUID(),amount:'1'},409);

  const late=await order(781,'13:00');
  await store.claim(late.id,'112','-100111');
  await checkout(late,781);
  const latePayment=bank.lastPayment(late.id);
  Object.assign(latePayment,{status:'canceled',cancellation_details:{reason:'3d_secure_failed'}});
  await hook('live','payment.canceled',latePayment);
  assert.equal((await payRow(late)).status,'canceled');
  await checkout(late,781);
  const retry=bank.lastPayment(late.id);
  assert.notEqual(retry.id,latePayment.id);
  await pool.query("UPDATE bookings SET deadline=now()-interval '1 minute' WHERE id=$1",[late.id]);
  await store.expire();
  bank.succeed(retry);
  await hook('live','payment.succeeded',retry);
  assert.equal((await store.booking(late.id)).status,'refund_review');
  assert.match((await payRow(late)).review_reason,/после срока/);

  const recovery=await order(782,'14:00');
  await store.claim(recovery.id,'112','-100111');
  await checkout(recovery,782);
  bank.succeed(bank.lastPayment(recovery.id));
  await new Promise(resolve=>server.close(resolve));
  await serverStart();
  await mode('manual');
  assert.equal((await order(783,'15:00')).payment_mode,'manual');
  await pool.query('UPDATE yookassa_payments SET next_check=now() WHERE booking_id=$1',[recovery.id]);
  const sent=[];
  stop=yookassa.start({sendMessage:async(...data)=>{sent.push(data);}});
  const until=Date.now()+8000;
  while(Date.now()<until) {
    if((await store.booking(recovery.id)).status==='confirmed'&&sent.some(([id,text])=>id==='1002'&&text.includes('Заказ: №'+recovery.id))) break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.equal((await store.booking(recovery.id)).status,'confirmed');
  for (const id of ['1001','1002']) {
    assert.equal(sent.filter(([chat,text])=>chat===id&&text.includes('✅ Оплата получена')&&text.includes(livePayment.id)).length,1);
  }
  assert.ok(sent.some(([id,text])=>id==='1002'&&text.includes('Заказ: №'+recovery.id)));

  await pool.query("UPDATE bookings SET starts_at=now()-interval '2 hours',ends_at=now()-interval '1 hour' WHERE id=$1",[recovery.id]);
  await req('/api/admin/orders/'+recovery.id+'/complete',admin,{});
  await req('/api/admin/orders/'+recovery.id+'/payout',admin,{});
  const settled=await payRow(recovery);
  await req(adminPath+'/'+settled.id+'/refund',admin,{...partial,id:randomUUID(),amount:'100'});
  const adjusted=await store.one(pool,'SELECT * FROM booking_finance WHERE id=$1',[recovery.id]);
  assert.equal(Number(adjusted.paid_minor)-Number(adjusted.payout_minor),8000);
  assert.equal(Number((await stats()).overpaid),80);
});
