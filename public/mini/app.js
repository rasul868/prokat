'use strict';
const $=id=>document.getElementById(id),tg=window.Telegram?.WebApp;tg?.ready();tg?.expand();
const state={catalog:null,service:null,tab:'new',busy:false,requestKey:null,qr:new Map(),orders:[],payOpen:new Set(),sending:new Set(),checkouts:new Map()};
const rub=n=>Number(n).toLocaleString('ru-RU')+' ₽';
const dt=v=>new Date(v).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'short',timeStyle:'short'});
const statuses={open:'Ищем инструктора',awaiting_payment:'Инструктор найден — оплатите заказ',payment_review:'Ожидаем подтверждения оплаты',confirmed:'Оплата подтверждена',completed:'Услуга оказана',cancelled:'Отменён',expired:'Срок истёк',refund_review:'Администратор проверяет возврат',refunded:'Возврат отмечен'};
const headers=()=>({'Content-Type':'application/json','X-Telegram-Init-Data':tg?.initData||''});
function el(tag,t,cls){const e=document.createElement(tag);if(t!==undefined)e.textContent=t;if(cls)e.className=cls;return e;}
function notice(t){$('notice').textContent=t||'';}
async function api(url,options={}){const r=await fetch('/api/mini'+url,{...options,headers:{...headers(),...options.headers}});if(!r.ok){let j;try{j=await r.json();}catch{}throw Error(j?.error||'Ошибка '+r.status);}return r.json();}
function opts(node,values){const old=node.value;node.replaceChildren(...values.map(([v,t])=>{const o=el('option',t);o.value=v;return o;}));if(values.some(([v])=>String(v)===old))node.value=old;}
function updateTimes(){if(!state.service)return;const duration=Number($('duration').value),day=$('date').value;const times=[];for(let h=8;h<18;h++){const t=String(h).padStart(2,'0')+':00';if(h+duration<=18&&new Date(day+'T'+t+':00+03:00')>new Date())times.push([t,t]);}opts($('time'),times);$('submit').disabled=!times.length||state.busy;updatePrice();}
function amount(){return Number($('duration').value)*($('level').value==='Дети'?state.service.child_price:state.service.unit_price);}
function updatePrice(){if(state.service)$('total').textContent=rub(amount());}
function choose(s){if(state.busy)return;state.service=s;state.requestKey=null;$('form').hidden=false;$('categoryTitle').textContent=s.name;opts($('duration'),[1,2,3].map(i=>[i,`${i} ч.`]));for(const b of $('services').children)b.classList.toggle('selected',b.dataset.id===s.id);updateTimes();$('form').scrollIntoView({behavior:'smooth',block:'nearest'});}
function tab(t){state.tab=t;$('newPane').hidden=t!=='new';$('ordersPane').hidden=t!=='orders';$('newTab').classList.toggle('active',t==='new');$('ordersTab').classList.toggle('active',t==='orders');if(t==='orders'){render();void loadOrders();}}
function button(t,fn,cls){const b=el('button',t,cls);b.type='button';b.onclick=async()=>{b.disabled=true;try{await fn();}catch(e){notice(e.message);}finally{b.disabled=false;}};return b;}
async function action(b,a){if(state.sending.has(b.id))return;if(a==='cancel'&&!confirm(b.payment_mode==='manual'?'Отменить заказ? Если вы перевели деньги, сначала сообщите об оплате.':'Отменить заказ? Если ЮKassa уже списала деньги, администратор проверит платёж.'))return;if(a==='paid'&&!confirm(state.catalog.demo?'Подтвердить тестовую оплату?':'Вы действительно перевели точную сумму?'))return;state.sending.add(b.id);try{const updated=await api(`/orders/${b.id}/${a}`,{method:'POST',body:'{}'});state.payOpen.delete(b.id);state.orders=state.orders.map(o=>o.id===b.id?updated:o);lastSnapshot='';render();await loadOrders();}finally{state.sending.delete(b.id);}}
async function copyValue(value){try{await navigator.clipboard.writeText(value);}catch{const field=el('textarea');field.value=value;field.style.position='fixed';field.style.opacity='0';document.body.append(field);field.select();const ok=document.execCommand('copy');field.remove();if(!ok)throw Error('Не удалось скопировать. Выделите номер вручную.');}notice('Скопировано.');}
async function fillPayment(b,panel){const loading=el('p','Загружаем реквизиты…');panel.append(loading);try{const r=await api(`/orders/${b.id}/payment`);loading.remove();if(r.demo){panel.append(el('p','Оплата будет доступна после подтверждения администратора.'));}else{if(r.qr){const img=el('img');img.alt='QR для оплаты';panel.append(img);try{const response=await fetch(`/api/mini/orders/${b.id}/qr`,{headers:headers()});if(!response.ok)throw Error('QR недоступен');const url=URL.createObjectURL(await response.blob());img.onload=()=>URL.revokeObjectURL(url);img.onerror=()=>URL.revokeObjectURL(url);img.src=url;panel.append(el('p','Сохраните QR или сделайте скриншот и откройте его в приложении банка, если оно поддерживает оплату из галереи.'));}catch{img.remove();panel.append(el('p','QR не загрузился. Воспользуйтесь переводом по телефону, если он указан, или обратитесь к администратору.'));if(!r.phone)throw Error('QR недоступен');}}if(r.phone){const box=el('div',undefined,'transfer-details');box.append(el('p','Перевод по номеру телефона'),el('strong',r.phone),button('Скопировать номер',()=>copyValue(r.phone)));panel.append(box);}if(r.bank)panel.append(el('p','Банк: '+r.bank));if(r.recipient)panel.append(el('p','Получатель: '+r.recipient));panel.append(button('Скопировать сумму',()=>copyValue(String(b.amount))),el('p',r.instruction,'steps'));}panel.append(button('Перевод выполнен',()=>action(b,'paid'),'primary'));}catch(e){loading.remove();panel.append(el('p',e.message),button('Повторить',()=>{render();}));}}
function contact(b){if(b.worker_username){const url='https://t.me/'+b.worker_username;if(tg?.initData&&tg.openTelegramLink)tg.openTelegramLink(url);else window.open(url,'_blank','noopener');}else if(tg?.initData){notice('У инструктора нет публичного username. Откройте личное сообщение от нашего бота и нажмите «Связаться с исполнителем».');}else notice('Откройте Telegram: ссылка на профиль доступна в подтверждении от бота.');}
function openCheckout(url){
 if(tg?.initData&&tg.openLink)tg.openLink(url);
 else window.open(url,'_blank','noopener,noreferrer');
}
async function checkout(b){
 if(state.sending.has(b.id))return;
 state.sending.add(b.id);
 try{
  notice('');
  const result=await api('/orders/'+b.id+'/checkout',{method:'POST',body:'{}'});
  const current=state.orders.find(order=>order.id===b.id);
  if(result.url&&current?.status==='awaiting_payment'&&new Date(current.deadline)>new Date()){
   state.checkouts.set(b.id,result.url);
   if(navigator.userActivation?.isActive)openCheckout(result.url);
  }else if(result.status==='canceled'){
   notice('Платёж отменён. Если срок заказа ещё действует, можно попробовать снова.');
  }else{
   notice('Проверяем оплату. Статус заказа обновится автоматически.');
  }
  await loadOrders();
 }finally{
  state.sending.delete(b.id);
  render();
 }
}
function render(){if(state.tab!=='orders'||!state.catalog)return;const frag=document.createDocumentFragment();if(!state.orders.length)frag.append(el('p','У вас пока нет заказов.'));for(const b of state.orders){const item=el('article',undefined,'order');item.append(el('span','№'+b.id+(b.payment_mode==='test'?' · Тестовый заказ':''),'state'),el('h3',b.service_name),el('p',`${dt(b.starts_at)} — ${dt(b.ends_at)} (МСК)`),el('p',`${b.quantity} чел. · ${b.details}`),el('strong',(b.status==='open'?'Ориентир: ':'')+rub(b.amount)),el('p',statuses[b.status]||b.status,'state'));if(b.worker_name)item.append(el('p','Инструктор: '+b.worker_name));const actions=el('div',undefined,'actions');if(b.status==='open')item.append(el('p','Мы отправили запрос в группу инструкторов. Когда один примет его, здесь появится итоговая цена.'));if(b.status==='awaiting_payment'&&new Date(b.deadline)>new Date()){
 item.append(el('p','Оплатить до '+dt(b.deadline)+' (МСК).'));
 if(b.payment_mode!=='manual'){
  const url=state.checkouts.get(b.id);
  const pay=button(url?'Открыть страницу ЮKassa':b.checkout_status==='canceled'?'Повторить оплату':'Оплатить через ЮKassa',
   ()=>url?openCheckout(url):checkout(b),'primary');
  pay.disabled=state.sending.has(b.id);
  actions.append(pay);
  if(b.checkout_status==='waiting_for_capture')item.append(el('p','ЮKassa обрабатывает платёж. Статус обновится автоматически.'));
 }else if(!state.payOpen.has(b.id))actions.append(button('Оплатить',()=>{state.payOpen.add(b.id);render();},'primary'));
 else{const panel=el('div',undefined,'pay-panel');panel.append(el('h3','Оплата заказа'),el('strong',rub(b.amount)));void fillPayment(b,panel);panel.append(button('Закрыть оплату',()=>{state.payOpen.delete(b.id);render();}));item.append(panel);}
}
 if(b.status==='payment_review'){const p=el('div',undefined,'waiting');p.append(el('span','◷','waiting-icon'),el('h3','Ожидаем подтверждения заказа'),el('p','Администратор проверяет поступление денег. Статус обновится автоматически. Не переводите деньги повторно.'));item.append(p);}
 if(b.status==='refund_review')item.append(el('p','Не переводите деньги повторно. Администратор свяжется с вами при необходимости.'));
 if(b.worker_id)actions.append(button('Связаться с инструктором',()=>contact(b),'primary'));
 if(Number(b.refunded_minor))item.append(el('p','ЮKassa подтвердила возврат '+rub(Number(b.refunded_minor)/100)+'.'));
 if(['expired','cancelled'].includes(b.status)&&b.worker_name&&b.payment_mode==='manual')actions.append(button('Я уже перевёл деньги',()=>action(b,'paid')));
 if(['open','awaiting_payment'].includes(b.status))actions.append(button('Отменить',()=>action(b,'cancel')));
 if(actions.childElementCount)item.append(actions);frag.append(item);}
 $('orders').replaceChildren(frag);}
let lastSnapshot='';function apply(list){const raw=JSON.stringify(list);if(raw===lastSnapshot)return;lastSnapshot=raw;state.orders=list;for(const [id,url] of state.qr)if(!list.some(b=>b.id===id&&b.status==='awaiting_payment')){URL.revokeObjectURL(url);state.qr.delete(id);}for(const id of state.checkouts.keys())if(!list.some(b=>b.id===id&&b.status==='awaiting_payment'&&b.checkout_status==='pending'))state.checkouts.delete(id);render();}
async function loadOrders(){try{apply(await api('/orders'));}catch(e){notice(e.message);}}
async function live(){while(true){try{const r=await fetch('/api/mini/live',{headers:headers()});if(!r.ok||!r.body)throw Error('Нет подключения');$('liveStatus').textContent='● В реальном времени';const reader=r.body.getReader(),decoder=new TextDecoder();let buf='';while(true){const {done,value}=await reader.read();if(done)break;buf+=decoder.decode(value,{stream:true});let i;while((i=buf.indexOf('\n\n'))>=0){const event=buf.slice(0,i);buf=buf.slice(i+2);if(event.startsWith('data: '))apply(JSON.parse(event.slice(6)));}}}catch(e){}$('liveStatus').textContent='↻ Переподключение';await loadOrders();await new Promise(r=>setTimeout(r,2500));}}
$('newTab').onclick=()=>tab('new');$('ordersTab').onclick=()=>tab('orders');for(const id of ['date','duration','quantity','time','level'])$(id).addEventListener('change',()=>{state.requestKey=null;updateTimes();});
$('form').addEventListener('submit',async e=>{e.preventDefault();if(state.busy||!state.service)return;state.busy=true;$('submit').disabled=true;state.requestKey||=globalThis.crypto?.randomUUID?.()||`${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;try{const d={service:state.service.id,date:$('date').value,time:$('time').value,duration:Number($('duration').value),quantity:Number($('quantity').value),level:$('level').value,key:state.requestKey,amount:amount()};const b=await api('/orders',{method:'POST',body:JSON.stringify(d)});state.requestKey=null;state.orders=[b,...state.orders.filter(x=>x.id!==b.id)];notice('Заявка №'+b.id+' отправлена.');tab('orders');window.scrollTo(0,0);}catch(e){notice(e.message);}finally{state.busy=false;updateTimes();}});
function setupNotifications(){if(!tg?.initData)return;const panel=$('notificationAccess'),status=$('notificationAccessStatus');if(tg.initDataUnsafe?.user?.allows_write_to_pm)return;panel.hidden=false;const username=state.catalog.botUsername;const openChat=()=>{if(username&&/^[A-Za-z0-9_]{5,32}$/.test(username))tg.openTelegramLink('https://t.me/'+username);else status.textContent='Откройте личный чат бота и нажмите /start.';};$('openBotChat').hidden=!username;$('openBotChat').onclick=openChat;$('allowNotifications').onclick=()=>{if(typeof tg.requestWriteAccess!=='function'||(tg.isVersionAtLeast&&!tg.isVersionAtLeast('6.9'))){status.textContent='Откройте личный чат бота и нажмите /start.';return;}try{tg.requestWriteAccess(granted=>{if(granted){panel.hidden=true;notice('Личные уведомления разрешены.');}else status.textContent='Уведомления не включены. Заказы всё равно доступны в приложении.';});}catch{status.textContent='Откройте личный чат бота и нажмите /start.';}};}
async function init(){try{state.catalog=await api('/catalog');setupNotifications();$('support').textContent=state.catalog.support;opts($('date'),state.catalog.dates.map(d=>[d,new Date(d+'T12:00:00+03:00').toLocaleDateString('ru-RU',{timeZone:'Europe/Moscow',weekday:'short',day:'numeric',month:'long'})]));for(const s of state.catalog.services){const b=button('',()=>choose(s),'service');b.dataset.id=s.id;b.append(el('span',s.id==='ski'?'⛷️':'🏂','emoji'),el('span',s.name),el('small','Базовый тариф '+rub(s.unit_price)+' / час'));$('services').append(b);}if(new URLSearchParams(location.search).has('orders')||tg?.initDataUnsafe?.start_param==='orders')tab('orders');void live();}catch(e){notice(e.message);}}void init();
