const qr=require('../qr');
const requisites=require('./requisites');
const {config}=require('../config');
const {money,formatDate}=require('../domain');
// Provider contract: create/send instructions; later add bank checkout + verified webhook.
const provider = {
  name:'manual_qr',
  ready:async(c)=>config.demo||await qr.exists(c)||!!(await requisites.get(c)).phone,
  async send(telegram,b) {
    const text=`Заказ №${b.id}\nИсполнитель: ${b.worker_name}\nСумма: ${money(b.amount)}\nОплатить до ${formatDate(b.deadline)} (МСК).\nВведите точную сумму при переводе. После перевода нажмите «Я оплатил». Не переводите повторно. Если срок истёк, свяжитесь с администратором.`;
    const keyboard={reply_markup:{inline_keyboard:[[{text:'💳 Я оплатил',callback_data:`paid:${b.id}`}],[{text:'Отменить заказ',callback_data:`cancel:${b.id}`}]]}};
    if(config.demo) return telegram.sendMessage(b.customer_id,`🧪 ТЕСТОВЫЙ РЕЖИМ — НЕ ПЕРЕВОДИТЕ ДЕНЬГИ.\n${text}`,keyboard);
    const image=await qr.get(),r=await requisites.get();
    const details=r.phone?`\nТелефон: ${r.phone}\nБанк: ${r.bank}\nПолучатель: ${r.recipient}`:'';
    if(!image){if(!r.phone)throw new Error('Реквизиты не настроены');return telegram.sendMessage(b.customer_id,text+details,keyboard);}
    if(details)await telegram.sendMessage(b.customer_id,details.trim());
    return telegram.sendPhoto(b.customer_id,{source:image.image,filename:image.mime==='image/png'?'qr.png':'qr.jpg'},{caption:text,...keyboard});
  }
};
module.exports=provider;
