const {randomUUID} = require('node:crypto');
const {pool, tx} = require('../db');
const {config} = require('../config');
const store = require('../store');
const {formatDate, money} = require('../domain');
const {credentials, uuid, fail, parseRubles, verifyPayment, verifyRefund, checkoutUrl, cancellation, createClient} = require('./yookassa-client');

const webhookPath = mode => '/api/payments/yookassa' + (mode === 'test' ? '/test' : '') + '/webhook';
const testAllowed = customer => config.demo && config.yookassa.testUsers.includes(String(customer));
const modeAvailable = mode => !!credentials(config, mode) &&
  (mode === 'test' || (!config.demo && config.yookassa.liveEnabled));
const currentMode = async (c = pool) => (await store.one(c, 'SELECT mode FROM yookassa_settings WHERE id=1')).mode;
const modeFor = async (c, customer) => {
  const mode = await currentMode(c);
  if (!modeAvailable(mode) || (mode === 'test' && !testAllowed(customer))) return 'manual';
  return mode;
};
const paymentById = id => store.one(pool, 'SELECT * FROM yookassa_payments WHERE id=$1', [id]);
const bookingExpired = b => !b.deadline || new Date(b.deadline).getTime() <= Date.now();
const canRetry = row => Date.now() - new Date(row.created_at).getTime() < 23 * 3600000;
const isFinal = status => ['succeeded', 'canceled'].includes(status);
const unknownResult = 'Срок безопасного повтора истёк. Сверьте операцию в кабинете ЮKassa.';

function apiFor(mode, shopId) {
  const account = credentials(config, mode);
  if (!account || (shopId && shopId !== account.shopId)) {
    throw fail('Нет настроек API для магазина этой операции.', 409);
  }
  return createClient(account);
}

async function setMode(mode) {
  if (!['manual', 'test', 'live'].includes(mode)) throw fail('Неизвестный режим.');
  if (mode !== 'manual') {
    if (!modeAvailable(mode)) throw fail('Режим недоступен. Проверьте Environment.');
    await apiFor(mode).check();
  }
  return tx(async c => {
    await c.query('UPDATE yookassa_settings SET mode=$1 WHERE id=1', [mode]);
    await store.audit(c, null, 'admin', 'payment_mode:' + mode);
    return {mode};
  });
}

async function event(c, p, objectId, kind, detail) {
  return store.one(c, `INSERT INTO yookassa_events(payment_id,object_id,kind,detail)
    VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`, [p.id, objectId, kind, detail || null]);
}

async function delivery(c, eventId, chat, text, link, label) {
  if (!chat || String(chat) === '999000000001') return;
  await c.query(`INSERT INTO yookassa_delivery(event_id,chat_id,text,link,link_label)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [eventId, String(chat), text, link || null, label || null]);
}

async function notify(c, p, objectId, kind, title, detail, related) {
  const logged = await event(c, p, objectId, kind, detail);
  if (!logged) return;
  const b = p.booking_id && await store.one(c, `SELECT b.*,u.name customer_name,w.username worker_username
    FROM bookings b JOIN users u ON u.telegram_id=b.customer_id
    LEFT JOIN workers w ON w.telegram_id=b.worker_id WHERE b.id=$1`, [p.booking_id]);
  const prefix = p.mode === 'test' ? '🧪 ТЕСТ\n' : '';
  const booking = b ? `Заказ: №${b.id}\nКлиент: ${b.customer_name}\nУслуга: ${b.service_name}\nИнструктор: ${b.worker_name}\nДата и время: ${formatDate(b.starts_at)} (МСК)\n` : '';
  const text = `${prefix}${title}\n\n${booking}Сумма: ${money(Number(p.amount_minor) / 100)}\nСпособ оплаты: ЮKassa\nID платежа: ${p.external_id || 'ещё не получен'}${detail ? '\n' + detail : ''}`;
  const url = config.publicUrl + '/admin/mobile/?' + (b ? 'order=' + b.id : 'payment=' + p.id);
  for (const id of config.admins) await delivery(c, logged.id, id, text, url, b ? 'Открыть заказ в CRM' : 'Открыть платёж в CRM');
  if (related === 'confirmed' && b) {
    const msg = `${prefix}✅ Оплата заказа №${b.id} подтверждена.\n${b.service_name} · ${formatDate(b.starts_at)} (МСК)\n${money(b.amount)}`;
    await delivery(c, logged.id, b.worker_id, msg + '\nКлиент: ' + b.customer_name, 'tg://user?id=' + b.customer_id, 'Связаться с клиентом');
    await delivery(c, logged.id, b.customer_id, msg + '\nИнструктор: ' + b.worker_name,
      b.worker_username ? 'https://t.me/' + b.worker_username : 'tg://user?id=' + b.worker_id, 'Связаться с инструктором');
  }
  if (related === 'refunded' && b) {
    await delivery(c, logged.id, b.customer_id, prefix + 'ЮKassa подтвердила возврат по заказу №' + b.id + '.\n' + detail);
  }
}

async function applyPayment(row, object, hook) {
  const p = verifyPayment(object, row);
  const url = checkoutUrl(p);
  return tx(async c => {
    const old = await store.one(c, 'SELECT * FROM yookassa_payments WHERE id=$1 FOR UPDATE', [row.id]);
    verifyPayment(p, old);
    if (hook) await event(c, old, p.id, 'webhook:' + hook);
    if (isFinal(old.status) && p.status !== old.status) return old;
    if (old.status === 'waiting_for_capture' && p.status === 'pending') return old;
    const reason = cancellation(p);
    const updated = await store.one(c, `UPDATE yookassa_payments
      SET external_id=$2,status=$3,checkout_url=$4,refundable=$5,last_error=$6,updated_at=now(),
          confirmed_at=CASE WHEN $3='succeeded' THEN COALESCE(confirmed_at,now()) ELSE confirmed_at END,
          next_check=now()+interval '30 seconds'
      WHERE id=$1 RETURNING *`, [old.id, p.id, p.status, url, p.refundable === true, reason]);
    if (old.status === p.status) return updated;
    if (p.status === 'canceled') {
      await notify(c, updated, p.id, 'payment.canceled', 'Оплата отменена', reason);
      return updated;
    }
    if (p.status !== 'succeeded') {
      await event(c, updated, p.id, 'payment.' + p.status);
      return updated;
    }
    let confirmed = false;
    if (old.booking_id) {
      const b = await store.one(c, 'SELECT * FROM bookings WHERE id=$1 FOR UPDATE', [old.booking_id]);
      const paidAt = Date.parse(p.captured_at);
      const beforeDeadline = Number.isFinite(paidAt) && paidAt <= +new Date(b.deadline);
      confirmed = b.payment_mode === old.mode && b.status === 'awaiting_payment' && b.worker_id !== null
        && !b.deleted_at && !bookingExpired(b) && beforeDeadline && Number(old.amount_minor) === b.amount * 100;
      const review = 'Оплата поступила после срока или заказ больше недоступен. Проверьте поступление и оформите возврат.';
      const status = confirmed ? 'confirmed' : 'refund_review';
      await c.query(`UPDATE bookings SET status=$2,deadline=NULL,payment_review_reason=$3,updated_at=now()
        WHERE id=$1`, [b.id, status, confirmed ? null : review]);
      await c.query(`UPDATE payments SET status=$2,external_id=$3,verified_at=now()
        WHERE booking_id=$1 AND provider='yookassa'`, [b.id, confirmed ? 'verified' : 'refund_review', p.id]);
      await store.audit(c, b.id, 'yookassa', confirmed ? 'confirmed' : 'late_payment');
      await store.queue(c, b.id, 'group');
      if (!confirmed) {
        await c.query('UPDATE yookassa_payments SET review_reason=$2 WHERE id=$1', [old.id, review]);
        updated.review_reason = review;
      }
    }
    await notify(c, updated, p.id, 'payment.succeeded',
      updated.review_reason ? '⚠️ Получена оплата, требующая проверки' : '✅ Оплата получена',
      updated.review_reason, confirmed ? 'confirmed' : null);
    return updated;
  });
}

async function operationError(row, error, p = row) {
  const isPayment = p === row;
  const table = isPayment ? 'yookassa_payments' : 'yookassa_refunds';
  // Only application/API error messages generated by this adapter are safe to store.
  const message = error.paymentError ? error.message : 'Внутренняя ошибка при проверке ЮKassa.';
  await tx(async c => {
    const saved = await c.query(`UPDATE ${table} SET last_error=$2,next_check=now()+
      CASE WHEN external_id IS NULL AND created_at<now()-interval '23 hours' THEN interval '6 hours' ELSE interval '2 minutes' END
      WHERE id=$1 AND status=$3 AND date_trunc('milliseconds',updated_at)=$4::timestamptz`, [row.id, message, row.status, row.updated_at]);
    if (saved.rowCount) await notify(c, p, row.id, isPayment ? 'payment.error' : 'refund.error', '⚠️ Ошибка ЮKassa', message);
  });
}

async function recoverPayment(api, row) {
  const filters = {'created_at.gte': new Date(+new Date(row.created_at) - 60000).toISOString(),
    'created_at.lte': new Date(+new Date(row.created_at) + 24 * 3600000).toISOString()};
  for await (const p of listAll(api.listPayments, filters)) {
    if (p.metadata?.arkhyz_payment_id === row.id) return api.getPayment(p.id);
  }
  throw fail(unknownResult, 409);
}

async function* listAll(list, filters) {
  let cursor;
  do {
    const page = await list({...filters, limit: 100, ...(cursor && {cursor})});
    if (!Array.isArray(page.items) || (cursor && cursor === page.next_cursor)) throw fail('ЮKassa вернула некорректный список.', 502);
    yield* page.items;
    cursor = page.next_cursor;
  } while (cursor);
}

async function refreshPayment(row, create = false) {
  try {
    const api = apiFor(row.mode, row.shop_id);
    let p;
    if (row.external_id) {
      p = await api.getPayment(row.external_id);
    } else {
      if (create && modeAvailable(row.mode) && canRetry(row)) {
        await api.check();
        const b = row.booking_id && await store.booking(row.booking_id);
        if (!b || (b.status === 'awaiting_payment' && !bookingExpired(b))) {
          p = await api.createPayment(row);
          if (p.status !== 'pending') p = await api.getPayment(verifyPayment(p, row).id);
        }
      }
      if (!p) p = await recoverPayment(api, row);
    }
    return await applyPayment(row, p);
  } catch (error) {
    await operationError(row, error);
    throw error;
  }
}

async function startCheckout(id, customer) {
  const row = await tx(async c => {
    const b = await store.one(c, 'SELECT * FROM bookings WHERE id=$1 AND customer_id=$2 FOR UPDATE', [id, customer]);
    if (!b || b.deleted_at || !b.worker_id || b.status !== 'awaiting_payment' || bookingExpired(b)
        || !modeAvailable(b.payment_mode) || (b.payment_mode === 'test' && !testAllowed(customer))) {
      throw fail('Оплата недоступна для этого заказа.', 409);
    }
    const existing = await store.one(c, `SELECT * FROM yookassa_payments
      WHERE booking_id=$1 AND status <> 'canceled'`, [id]);
    if (existing) return existing;
    return insertPayment(c, randomUUID(), b.payment_mode, b.id, b.amount * 100);
  });
  const p = await refreshPayment(row, true);
  return {status: p.status, url: p.status === 'pending' ? p.checkout_url : null};
}

async function insertPayment(c, id, mode, bookingId, minor) {
  const account = credentials(config, mode);
  if (!account) throw fail('Укажите настройки магазина в Environment.', 409);
  const bot = config.actualBotUsername || config.botUsername;
  const miniApp = /^[a-zA-Z0-9_]{5,32}$/.test(bot) ? 'https://t.me/' + bot + '?startapp=orders' : config.publicUrl + '/mini/?orders=1';
  const url = bookingId ? miniApp : config.publicUrl + '/admin/?payment=' + id;
  const row = await store.one(c, `INSERT INTO yookassa_payments(id,booking_id,mode,shop_id,amount_minor,return_url)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING RETURNING *`, [id, bookingId, mode, account.shopId, minor, url]);
  if (row) {
    await event(c, row, id, 'payment.creating');
    return row;
  }
  const old = await store.one(c, 'SELECT * FROM yookassa_payments WHERE id=$1', [id]);
  if (old.booking_id !== bookingId || old.mode !== mode || Number(old.amount_minor) !== minor) {
    throw fail('Параметры запроса уже зафиксированы.', 409);
  }
  return old;
}

async function createTest(id, value) {
  const minor = parseRubles(value);
  if (!uuid(id) || minor > 1000000) throw fail('Введите сумму от 1 до 10 000 ₽ и повторите запрос.');
  const row = await tx(c => insertPayment(c, id, 'test', null, minor));
  return refreshPayment(row, true);
}

async function refundTotals(c, paymentId) {
  const row = await store.one(c, `SELECT
    COALESCE(SUM(amount_minor) FILTER (WHERE status='succeeded'),0) refunded,
    COALESCE(SUM(amount_minor) FILTER (WHERE status IN ('creating','pending')),0) reserved
    FROM yookassa_refunds WHERE payment_id=$1`, [paymentId]);
  return {refunded: Number(row.refunded), reserved: Number(row.reserved)};
}

async function applyRefund(p, object, localId, hook = false) {
  const minor = verifyRefund(object, p);
  return tx(async c => {
    p = await store.one(c, 'SELECT * FROM yookassa_payments WHERE id=$1 FOR UPDATE', [p.id]);
    if (p.status !== 'succeeded') throw fail('Исходная оплата ещё не подтверждена.', 409);
    const b = p.booking_id && await store.one(c, 'SELECT * FROM bookings WHERE id=$1 FOR UPDATE', [p.booking_id]);
    const hint = object.metadata?.arkhyz_refund_id;
    let old = await store.one(c, 'SELECT * FROM yookassa_refunds WHERE external_id=$1', [object.id]);
    if (!old && uuid(localId || hint)) {
      old = await store.one(c, 'SELECT * FROM yookassa_refunds WHERE id=$1 AND payment_id=$2', [localId || hint, p.id]);
    }
    if (localId && old?.id !== localId) throw fail('Ответ ЮKassa относится к другому возврату.', 422);
    verifyRefund(object, p, old);
    if (hook) await event(c, p, object.id, 'webhook:refund.succeeded');
    if (old && isFinal(old.status) && old.external_id) return old;
    const {refunded} = await refundTotals(c, p.id);
    if (object.status === 'succeeded' && refunded + minor > Number(p.amount_minor)) {
      throw fail('Подтверждённые возвраты превышают сумму платежа.', 422);
    }
    const reason = cancellation(object);
    const id = old?.id || randomUUID();
    const row = await store.one(c, `INSERT INTO yookassa_refunds
      (id,payment_id,external_id,amount_minor,reason,status,confirmed_at,last_error,next_check)
      VALUES($1,$2,$3,$4,'Возврат из кабинета ЮKassa',$5,
        CASE WHEN $5='succeeded' THEN now() END,$6,now()+interval '30 seconds')
      ON CONFLICT(id) DO UPDATE SET external_id=EXCLUDED.external_id,status=EXCLUDED.status,
        updated_at=now(),confirmed_at=EXCLUDED.confirmed_at,last_error=EXCLUDED.last_error,next_check=EXCLUDED.next_check
      RETURNING *`, [id, p.id, object.id, minor, object.status, reason]);
    if (row.status === old?.status) return row;
    const detail = `Возврат: ${money(minor / 100)}\nID возврата: ${row.external_id}${reason ? '\n' + reason : ''}`;
    if (row.status === 'succeeded') {
      if (b) {
        const total = refunded + minor;
        const full = total === Number(p.amount_minor);
        const status = full && b.status !== 'completed' ? 'refunded' : b.status;
        await c.query(`UPDATE bookings SET refunded_minor=$2,status=$3,
          payment_review_reason=CASE WHEN $4 THEN NULL ELSE payment_review_reason END,updated_at=now() WHERE id=$1`,
        [b.id, total, status, full]);
        if (full) {
          await c.query(`UPDATE payments SET status='refunded',refunded_at=now()
            WHERE booking_id=$1 AND provider='yookassa'`, [b.id]);
          await store.queue(c, b.id, 'group', ...(b.status === 'confirmed' ? ['worker_closed'] : []));
        }
        await store.audit(c, b.id, 'yookassa', 'refund:' + row.external_id);
      }
      await notify(c, p, object.id, 'refund.succeeded', '↩️ Возврат подтверждён', detail, 'refunded');
    } else if (row.status === 'canceled') {
      await notify(c, p, object.id, 'refund.canceled', 'Возврат отменён', detail);
    } else {
      await event(c, p, object.id, 'refund.pending');
    }
    return row;
  });
}

async function syncRefunds(api, p, force = false) {
  if (p.status !== 'succeeded') return;
  for await (const r of listAll(api.listRefunds, {payment_id: p.external_id})) {
    const known = await store.one(pool, 'SELECT status FROM yookassa_refunds WHERE external_id=$1 AND payment_id=$2', [r.id, p.id]);
    if (!known || (!isFinal(known.status) && (force || known.status !== r.status))) {
      if (!uuid(r.id)) throw fail('ЮKassa вернула некорректный ID возврата.', 502);
      const actual = await api.getRefund(r.id);
      if (actual.id !== r.id) throw fail('ID возврата не совпадает с запросом.', 422);
      await applyRefund(p, actual);
    }
  }
}

async function refreshRefund(p, row) {
  try {
    const api = apiFor(p.mode, p.shop_id);
    const parent = verifyPayment(await api.getPayment(p.external_id), p);
    if (parent.status !== 'succeeded') throw fail('Исходная оплата не подтверждена ЮKassa.', 409);
    if (row.external_id) return await applyRefund(p, await api.getRefund(row.external_id), row.id);
    await syncRefunds(api, p);
    const saved = await store.one(pool, 'SELECT * FROM yookassa_refunds WHERE id=$1', [row.id]);
    if (saved.external_id || saved.status !== 'creating') return saved;
    if (!canRetry(row)) throw fail(unknownResult, 409);
    let result;
    try {
      result = await api.createRefund(p, row);
    } catch (error) {
      if (error.providerStatus === 400) {
        // A 400 rejects the submitted operation. A later verified refund can still be imported.
        await tx(async c => {
          await c.query('SELECT id FROM yookassa_payments WHERE id=$1 FOR UPDATE', [p.id]);
          const rejected = await c.query(`UPDATE yookassa_refunds SET status='canceled',last_error=$2,updated_at=now()
            WHERE id=$1 AND status='creating' AND external_id IS NULL`, [row.id, error.message]);
          if (rejected.rowCount) await notify(c, p, row.id, 'refund.error', '⚠️ Запрос возврата отклонён', error.message);
        });
      }
      throw error;
    }
    verifyRefund(result, p, row);
    const actual = await api.getRefund(result.id);
    if (actual.id !== result.id) throw fail('ID возврата не совпадает с запросом.', 422);
    return await applyRefund(p, actual, row.id);
  } catch (error) {
    await operationError(row, error, p);
    throw error;
  }
}

async function createRefund(p, data) {
  const minor = parseRubles(data.amount);
  const reason = typeof data.reason === 'string' ? data.reason.trim() : '';
  if (!uuid(data.id) || !reason || reason.length > 200 || data.confirm !== true) {
    throw fail('Укажите причину и подтвердите возврат.');
  }
  const known = await store.one(pool, 'SELECT * FROM yookassa_refunds WHERE id=$1', [data.id]);
  if (!known) {
    const api = apiFor(p.mode, p.shop_id);
    if (!p.external_id) throw fail('Операция оплаты ещё не подтверждена.', 409);
    p = await refreshPayment(p);
    await syncRefunds(api, p);
  }
  const row = await tx(async c => {
    p = await store.one(c, 'SELECT * FROM yookassa_payments WHERE id=$1 FOR UPDATE', [p.id]);
    const existing = await store.one(c, 'SELECT * FROM yookassa_refunds WHERE id=$1', [data.id]);
    if (existing) {
      if (existing.payment_id !== p.id || Number(existing.amount_minor) !== minor || existing.reason !== reason) {
        throw fail('Параметры запроса уже зафиксированы.', 409);
      }
      return existing;
    }
    if (p.booking_id) await c.query('SELECT id FROM bookings WHERE id=$1 FOR UPDATE', [p.booking_id]);
    if (p.status !== 'succeeded' || !p.refundable) throw fail('ЮKassa не разрешает возврат по этому платежу.', 409);
    const {refunded, reserved} = await refundTotals(c, p.id);
    if (reserved) throw fail('Сначала дождитесь результата предыдущего возврата.', 409);
    const available = Number(p.amount_minor) - refunded;
    if (minor > available || (available - minor > 0 && available - minor < 100)) throw fail('Сумма превышает доступный остаток или оставляет менее 1 ₽.', 409);
    const created = await store.one(c, `INSERT INTO yookassa_refunds(id,payment_id,amount_minor,reason)
      VALUES($1,$2,$3,$4) RETURNING *`, [data.id, p.id, minor, reason]);
    await event(c, p, created.id, 'refund.creating', reason);
    return created;
  });
  return isFinal(row.status) ? row : refreshRefund(p, row);
}

async function handleWebhook(mode, body) {
  const {event: kind, object} = body || {};
  if (body?.type !== 'notification' || !uuid(object?.id)
      || !['payment.succeeded', 'payment.canceled', 'refund.succeeded'].includes(kind)) return;
  const refund = kind === 'refund.succeeded';
  const externalId = refund ? object.payment_id : object.id;
  if (!uuid(externalId)) return;
  const hint = refund ? null : object.metadata?.arkhyz_payment_id;
  const p = await store.one(pool, `SELECT * FROM yookassa_payments WHERE mode=$1
    AND (external_id=$2 OR (external_id IS NULL AND id=$3))`, [mode, externalId, uuid(hint) ? hint : null]);
  if (!p) return;
  if (object.status !== kind.split('.')[1]) return;
  const already = await store.one(pool, 'SELECT id FROM yookassa_events WHERE payment_id=$1 AND object_id=$2 AND kind=$3',
    [p.id, object.id, 'webhook:' + kind]);
  if (already) return;
  const api = apiFor(mode, p.shop_id);
  try {
    const data = await api.getPayment(externalId);
    if (data.id !== externalId) return;
    verifyPayment(data, p);
    if (!refund && data.status === kind.split('.')[1]) await applyPayment(p, data, kind);
    if (refund && data.status === 'succeeded') {
      const result = await api.getRefund(object.id);
      if (result.id === object.id && result.status === 'succeeded') {
        verifyRefund(result, p);
        await applyPayment(p, data);
        await applyRefund({...p, status: 'succeeded'}, result, null, true);
      }
    }
  } catch (error) {
    if (error.status === 422 || error.providerStatus === 404) return;
    throw error;
  }
}

async function details(p) {
  const [refunds, events, notices] = await Promise.all([
    store.rows(pool, `SELECT id,external_id,amount_minor,currency,status,reason,created_at,updated_at,confirmed_at,last_error
      FROM yookassa_refunds WHERE payment_id=$1 ORDER BY created_at DESC`, [p.id]),
    store.rows(pool, 'SELECT kind,object_id,detail,created_at FROM yookassa_events WHERE payment_id=$1 ORDER BY id DESC', [p.id]),
    store.rows(pool, `SELECT d.status,d.last_error,d.updated_at,e.kind FROM yookassa_delivery d JOIN yookassa_events e
      ON e.id=d.event_id WHERE e.payment_id=$1 AND d.status IN ('failed','uncertain') ORDER BY d.updated_at DESC`, [p.id])
  ]);
  const used = refunds.filter(r => ['creating', 'pending', 'succeeded'].includes(r.status)).reduce((sum, r) => sum + Number(r.amount_minor), 0);
  const {return_url, shop_id, next_check, ...visible} = p;
  return {...visible, available_minor: Math.max(0, Number(p.amount_minor) - used), refunds, events, notices};
}

function routes(app, wrap) {
  for (const mode of ['test', 'live']) {
    app.post(webhookPath(mode), wrap(async (req, res) => {
      try {
        await handleWebhook(mode, req.body);
        res.sendStatus(200);
      } catch {
        res.sendStatus(503);
      }
    }));
  }
  const base = '/api/admin/yookassa';
  app.get(base, wrap(async (req, res) => {
    const filter = ['test', 'live'].includes(req.query.mode) ? req.query.mode : null;
    const before = req.query.before || null;
    if (before && !uuid(before)) throw fail('Некорректный указатель страницы.');
    const rows = await store.rows(pool, `SELECT id,booking_id,mode,amount_minor,currency,status,external_id,review_reason,created_at
      FROM yookassa_payments WHERE ($1::text IS NULL OR mode=$1)
      AND ($2::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM yookassa_payments WHERE id=$2))
      ORDER BY created_at DESC,id DESC LIMIT 51`, [filter, before]);
    res.json({mode: await currentMode(), testBookings: config.demo && config.yookassa.testUsers.length > 0,
      shops: Object.fromEntries(['test', 'live'].map(mode => [mode, {
        configured: !!credentials(config, mode), canEnable: modeAvailable(mode),
        webhook: config.publicUrl + webhookPath(mode)
      }])), rows: rows.slice(0, 50), next: rows.length > 50 ? rows[49].id : null});
  }));
  app.post(base + '/check', wrap(async (req, res) => res.json(await apiFor(req.body?.mode).check())));
  app.post(base + '/create', wrap(async (req, res) => res.json(await details(await createTest(req.body?.id, req.body?.amount)))));
  async function getRow(req) {
    const row = uuid(req.params.id) && await paymentById(req.params.id);
    if (!row) throw fail('Платёж не найден.', 404);
    return row;
  }
  app.get(base + '/:id', wrap(async (req, res) => res.json(await details(await getRow(req)))));
  app.post(base + '/:id/refresh', wrap(async (req, res) => {
    const row = await getRow(req);
    const p = await refreshPayment(row, req.body?.retry === true && !row.booking_id && row.mode === 'test');
    await syncRefunds(apiFor(p.mode, p.shop_id), p, true);
    res.json(await details(await paymentById(p.id)));
  }));
  app.post(base + '/:id/refund', wrap(async (req, res) => {
    const row = await getRow(req);
    await createRefund(row, req.body || {});
    res.json(await details(await paymentById(row.id)));
  }));
}

async function reconcile() {
  const payments = await store.rows(pool, `WITH due AS (
    SELECT id FROM yookassa_payments WHERE status IN ('creating','pending','waiting_for_capture')
      AND next_check<=now() ORDER BY next_check LIMIT 8 FOR UPDATE SKIP LOCKED
  ) UPDATE yookassa_payments p SET next_check=now()+interval '2 minutes' FROM due
    WHERE p.id=due.id RETURNING p.*`);
  const refunds = await store.rows(pool, `WITH due AS (
    SELECT id FROM yookassa_refunds WHERE status IN ('creating','pending')
      AND next_check<=now() ORDER BY next_check LIMIT 8 FOR UPDATE SKIP LOCKED
  ) UPDATE yookassa_refunds r SET next_check=now()+interval '2 minutes' FROM due
    WHERE r.id=due.id RETURNING r.*`);
  await Promise.allSettled([
    ...payments.map(row => refreshPayment(row, true)),
    ...refunds.map(async row => refreshRefund(await paymentById(row.payment_id), row))
  ]);
}

async function sendNotices(telegram) {
  await pool.query(`UPDATE yookassa_delivery SET status='uncertain',last_error='Отправка прервана. Проверьте чат Telegram.'
    WHERE status='sending' AND updated_at<now()-interval '5 minutes'`);
  const jobs = await store.rows(pool, `WITH due AS (
    SELECT event_id,chat_id FROM yookassa_delivery WHERE status='pending' AND next_attempt<=now()
    ORDER BY next_attempt LIMIT 20 FOR UPDATE SKIP LOCKED
  ) UPDATE yookassa_delivery d SET status='sending',attempts=attempts+1,updated_at=now() FROM due
    WHERE d.event_id=due.event_id AND d.chat_id=due.chat_id RETURNING d.*`);
  for (const job of jobs) {
    let status = 'sent', error = null, delay = 0;
    try {
      await telegram.sendMessage(job.chat_id, job.text, job.link ? {
        reply_markup: {inline_keyboard: [[{text: job.link_label, url: job.link}]]}
      } : undefined);
    } catch (e) {
      const code = e.response?.error_code;
      status = code === 429 && job.attempts < 12 ? 'pending' : code >= 400 && code < 500 ? 'failed' : 'uncertain';
      error = code ? 'Telegram HTTP ' + code : 'Доставка не подтверждена. Проверьте чат Telegram.';
      delay = Math.min(3600, Number(e.response?.parameters?.retry_after) || 30);
    }
    await pool.query(`UPDATE yookassa_delivery SET status=$3,last_error=$4,
      next_attempt=now()+$5*interval '1 second',updated_at=now() WHERE event_id=$1 AND chat_id=$2`,
    [job.event_id, job.chat_id, status, error, delay]);
  }
}

function start(telegram) {
  const timers = [[reconcile, 15000], [() => sendNotices(telegram), 2500]].map(([task, interval]) => {
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try { await task(); } catch { console.error('ЮKassa: ошибка фоновой обработки.'); }
      finally { running = false; }
    };
    void tick();
    return setInterval(tick, interval);
  });
  return () => timers.forEach(clearInterval);
}

module.exports = {currentMode, modeFor, modeAvailable, setMode, webhookPath, testAllowed, startCheckout, routes, start};
