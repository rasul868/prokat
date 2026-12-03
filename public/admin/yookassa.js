'use strict';
(() => {
  const root = $('yookassa');
  if (!root) return;

  const names = {manual: 'Ручной перевод', test: 'Тестовый магазин', live: 'Боевой магазин'};
  const statuses = {creating: 'Уточняется', pending: 'Ожидает подтверждения', waiting_for_capture: 'Ожидает списания',
    succeeded: 'Подтверждён', canceled: 'Отменён'};
  const kinds = {'payment.creating': 'Создание платежа', 'payment.pending': 'Ожидает оплаты',
    'payment.waiting_for_capture': 'Ожидает списания', 'payment.succeeded': 'Оплата подтверждена',
    'payment.canceled': 'Платёж отменён', 'payment.error': 'Ошибка оплаты',
    'refund.creating': 'Запрос возврата', 'refund.pending': 'Возврат ожидает подтверждения',
    'refund.succeeded': 'Возврат подтверждён', 'refund.canceled': 'Возврат отменён', 'refund.error': 'Ошибка возврата'};
  const cash = minor => rub(Number(minor) / 100);
  const msg = text => { $('ykMessage').textContent = text; };
  const checks = new Map(), pendingRefunds = new Map();
  let created, selected, cursor, revision = 0, selectionRevision = 0;

  function run(button, task) {
    if (button.disabled) return;
    button.disabled = true;
    msg('');
    void task().catch(e => msg(e.message)).finally(() => { button.disabled = false; });
  }

  function action(text, task, disabled = false) {
    const b = el('button', text);
    b.type = 'button';
    b.disabled = disabled;
    b.onclick = () => run(b, task);
    return b;
  }

  function renderShops(data) {
    $('ykMode').value = data.mode;
    const active = data.mode === 'manual' || data.shops[data.mode].canEnable ? data.mode : 'manual';
    $('ykModeStatus').textContent = 'Режим новых заказов: ' + names[active]
      + (active !== data.mode ? '. Сохранённый режим недоступен с текущими настройками.' : '')
      + (active === 'test' ? (data.testBookings
        ? '. Тестовые заказы доступны разрешённым Telegram ID.'
        : '. Тесты доступны из CRM. Туристы оплачивают вручную.') : '');
    for (const mode of ['test', 'live']) $('ykMode').querySelector('[value="'+mode+'"]').disabled = !data.shops[mode].canEnable;
    $('ykTest').hidden = !data.shops.test.configured;
    $('ykShops').replaceChildren(...Object.entries(data.shops).map(([mode, shop]) => {
      const card = el('div', undefined, 'yk-card');
      const status = el('p', checks.get(mode) || (shop.configured ? 'Реквизиты указаны. Подключение ещё не проверено.' : 'Укажите реквизиты в Render Environment.'));
      card.append(el('strong', names[mode]), status, el('code', shop.webhook), action('Проверить API', async () => {
        try {
          const result = await api('/yookassa/check', {mode});
          status.textContent = 'API доступен · магазин '+result.shopId+' · '+dt(new Date())+' МСК'
            +(result.fiscalization===true?' · в магазине включена фискализация'
              :result.fiscalization===null?' · кассу проверьте в кабинете ЮKassa':'');
        } catch (e) {
          status.textContent = e.message;
        }
        checks.set(mode, status.textContent);
      }, !shop.configured));
      return card;
    }));
  }

  async function history(append = false) {
    const request = ++revision;
    const query = new URLSearchParams({mode: $('ykFilter').value});
    if (append && cursor) query.set('before', cursor);
    const data = await api('/yookassa?' + query);
    if (request !== revision) return;
    renderShops(data);
    const rows = data.rows.map(p => {
      const card = el('div', undefined, 'yk-card');
      card.append(el('strong', (p.booking_id ? 'Заказ №'+p.booking_id : 'Платёж из CRM')+' · '+cash(p.amount_minor)),
        el('p', names[p.mode]+' · '+statuses[p.status]+' · '+dt(p.created_at)+' МСК'),
        el('code', p.external_id || p.id),
        action('Открыть', () => show(p.id)));
      if (p.review_reason) card.append(el('p', p.review_reason));
      return card;
    });
    if (append) $('ykRows').append(...rows);
    else $('ykRows').replaceChildren(...(rows.length ? rows : [el('p', 'Платежей пока нет.')]));
    cursor = data.next;
    $('ykMore').hidden = !cursor;
  }

  function refundForm(p) {
    const form = el('form');
    const amountLabel = el('label', 'Сумма возврата, ₽');
    const amount = el('input');
    amount.inputMode = 'decimal';
    amount.required = true;
    amount.value = (Number(p.available_minor) / 100).toFixed(2);
    amountLabel.append(amount);
    const reasonLabel = el('label', 'Причина возврата');
    const reason = el('input');
    reason.required = true;
    reason.maxLength = 200;
    reasonLabel.append(reason);
    const submit = el('button', 'Проверить и вернуть', 'primary');
    form.append(amountLabel, reasonLabel, submit);
    form.onsubmit = e => {
      e.preventDefault();
      const value = amount.value.trim();
      const why = reason.value.trim();
      if (!why) { msg('Укажите причину возврата.'); return; }
      if (!confirm((p.mode === 'test' ? 'ТЕСТОВЫЙ ВОЗВРАТ\n' : '')+
          (p.booking_id ? 'Заказ №'+p.booking_id : 'Платёж '+p.external_id)
          +'\nОплачено: '+cash(p.amount_minor)+'\nДоступно: '+cash(p.available_minor)
          +'\nК возврату: '+value+' ₽\nПричина: '+why+'\n\nПодтвердить возврат?')) return;
      run(submit, async () => {
        let token = pendingRefunds.get(p.id);
        if (!token || token.amount !== value || token.reason !== why) {
          token = {id: crypto.randomUUID(), amount: value, reason: why, confirm: true};
          pendingRefunds.set(p.id, token);
        }
        const updated = await api('/yookassa/'+p.id+'/refund', token);
        pendingRefunds.delete(p.id);
        if (selected === p.id) renderDetails(updated);
        await history();
      });
    };
    return form;
  }

  function renderDetails(p) {
    const card = $('ykDetails');
    const path = '/yookassa/'+p.id;
    const controls = el('div', undefined, 'yk-actions');
    controls.append(action('Сверить с API', async () => {
      const updated = await api(path+'/refresh', {retry: p.status === 'creating'});
      if (selected === p.id) renderDetails(updated);
      await history();
    }), action('Закрыть', async () => {
      selected = null;
      selectionRevision++;
      card.hidden = true;
    }));
    if (p.checkout_url) {
      const link = el('a', 'Открыть страницу оплаты');
      link.href = p.checkout_url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      controls.prepend(link);
    }
    card.replaceChildren(el('h4', (p.booking_id?'Заказ №'+p.booking_id:'Платёж из CRM')+' · '+names[p.mode]),
      el('p', cash(p.amount_minor)+' · '+statuses[p.status]+' · создан '+dt(p.created_at)+' МСК'),
      el('code', p.external_id || p.id), controls);
    if (p.confirmed_at) card.append(el('p', 'Подтверждён '+dt(p.confirmed_at)+' МСК'));
    if (p.review_reason) card.append(el('p', p.review_reason));
    if (p.last_error) card.append(el('p', 'ЮKassa: '+p.last_error, 'form-error'));
    if (p.status === 'succeeded') {
      card.append(el('h4', 'Возвраты'), el('p', 'Доступный остаток '+cash(p.available_minor)));
      if (p.refundable && Number(p.available_minor) >= 100 && !p.refunds.some(r => ['creating','pending'].includes(r.status))) {
        card.append(refundForm(p));
      }
    }
    for (const r of p.refunds) {
      card.append(el('p', cash(r.amount_minor)+' · '+statuses[r.status]+' · '+dt(r.confirmed_at || r.updated_at)
        +' МСК · '+r.reason+(r.last_error?' · '+r.last_error:'')), el('code', r.external_id || r.id));
    }
    card.append(el('h4','Журнал операций и HTTP-уведомлений'));
    const log = el('ul');
    for (const event of p.events) {
      const label = event.kind.startsWith('webhook:')?'Webhook '+event.kind.slice(8):(kinds[event.kind] || event.kind);
      log.append(el('li', dt(event.created_at)+' МСК · '+label+' · '+event.object_id+(event.detail?' · '+event.detail:'')));
    }
    for (const n of p.notices) log.append(el('li',dt(n.updated_at)+' МСК · Telegram · '+n.last_error));
    card.append(log);
    card.hidden = false;
  }

  async function show(id) {
    selected = id;
    const request = ++selectionRevision;
    const detail = await api('/yookassa/'+id);
    if (request !== selectionRevision) return;
    renderDetails(detail);
    $('ykDetails').scrollIntoView({block: 'nearest'});
  }

  $('ykReload').onclick = () => run($('ykReload'), async () => { await history(); if(selected) await show(selected); });
  $('ykMore').onclick = () => run($('ykMore'), () => history(true));
  $('ykFilter').onchange = () => history().catch(e => msg(e.message));
  $('ykSetMode').onclick = () => {
    const mode = $('ykMode').value;
    if (mode === 'live' && !confirm('Включить приём реальных платежей для новых заказов?')) return;
    run($('ykSetMode'), async () => { await api('/payment/mode',{mode}); await history(); });
  };
  $('ykTest').onsubmit = e => {
    e.preventDefault();
    const field = e.target.elements.amount;
    run(e.submitter, async () => {
      const value = field.value.trim();
      if (!created || created.amount !== value) created = {id:crypto.randomUUID(),amount:value};
      const payment = await api('/yookassa/create', created);
      created = null;
      field.value = '';
      selected = payment.id;
      renderDetails(payment);
      await history();
    });
  };
  document.querySelectorAll('[data-tab="payment"]').forEach(tab => tab.addEventListener('click', () => history().catch(e => msg(e.message))));
  window.showYooKassaPayment = async id => {
    document.querySelector('[data-tab="payment"]').click();
    try { await show(id); } catch (e) { msg(e.message); }
  };
  const initial = new URLSearchParams(location.search).get('payment');
  if (initial) void window.showYooKassaPayment(initial);
})();
