const BASE = 'https://api.yookassa.ru/v3';
const TEST_SHOP_ID = '1554031';
const uuid = value => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const fail = (message, status = 400) => Object.assign(new Error(message), {status, paymentError: true});

function credentials(config, mode) {
  if (!['test', 'live'].includes(mode)) return null;
  const {shopId, key} = config.yookassa[mode];
  if (config.apiProvider !== 'yookassa' || !/^https:\/\/[^/@?#\s]+$/.test(config.publicUrl)
      || !/^\d+$/.test(shopId || '') || !key || /\s/.test(key)) return null;
  if (mode === 'test' && !/^test_.+$/.test(key)) return null;
  if (mode === 'live' && (!/^live_.+$/.test(key) || shopId === TEST_SHOP_ID
      || shopId === config.yookassa.test.shopId)) return null;
  return {shopId, key, test: mode === 'test'};
}

function parseRubles(value) {
  const input = typeof value === 'string' ? value.trim().replace(',', '.') : '';
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(input)) throw fail('Введите сумму в рублях с точностью до копеек.');
  const [whole, fraction = ''] = input.split('.');
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (minor < 100) throw fail('Минимальная сумма — 1 ₽.');
  return minor;
}

function amount(minor) {
  const digits = String(minor).padStart(3, '0');
  return {value: digits.slice(0, -2) + '.' + digits.slice(-2), currency: 'RUB'};
}

function verifyPayment(p, row) {
  if (!p || !uuid(p.id) || (row.external_id && row.external_id !== p.id)
      || p.test !== (row.mode === 'test') || String(p.recipient?.account_id) !== row.shop_id
      || p.metadata?.arkhyz_payment_id !== row.id
      || p.metadata?.arkhyz_booking_id !== String(row.booking_id ?? 'sandbox')
      || p.amount?.currency !== row.currency || p.amount.value !== amount(row.amount_minor).value
      || !['pending', 'waiting_for_capture', 'succeeded', 'canceled'].includes(p.status)
      || (p.status === 'succeeded' && p.paid !== true)) {
    throw fail('Платёж не прошёл проверку магазина, статуса, суммы или заказа.', 422);
  }
  return p;
}

function verifyRefund(r, p, row) {
  if (!r || !uuid(r.id) || r.payment_id !== p.external_id || r.amount?.currency !== p.currency
      || !['pending', 'succeeded', 'canceled'].includes(r.status)
      || (r.test !== undefined && r.test !== (p.mode === 'test'))
      || (row && ((row.external_id && row.external_id !== r.id)
        || r.amount.value !== amount(row.amount_minor).value))) {
    throw fail('Возврат не прошёл проверку платежа или суммы.', 422);
  }
  return parseRubles(r.amount.value);
}

function checkoutUrl(p) {
  if (p.status !== 'pending') return null;
  let url;
  try { url = new URL(p.confirmation?.confirmation_url); } catch {}
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port
      || !/(^|\.)(yookassa|yoomoney)\.ru$/.test(url.hostname)) {
    throw fail('ЮKassa вернула неизвестный адрес оплаты.', 422);
  }
  return url.href;
}

const cancellation = object => {
  const reason = object.cancellation_details?.reason;
  return typeof reason === 'string' && /^[a-z_]{1,60}$/.test(reason) ? reason : null;
};

function createClient(store, fetcher = globalThis.fetch) {
  async function request(path, body, key) {
    const headers = {Authorization: 'Basic ' + Buffer.from(store.shopId + ':' + store.key).toString('base64')};
    if (body) Object.assign(headers, {'Content-Type': 'application/json', 'Idempotence-Key': key});
    let response, result;
    try {
      response = await fetcher(BASE + path, {headers, method: body ? 'POST' : 'GET',
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(10000), redirect: 'error'});
      result = await response.json();
    } catch {
      throw fail('ЮKassa не ответила или прислала нечитаемый ответ. Статус можно проверить повторно.', 503);
    }
    if (!response.ok) {
      const code = typeof result?.code === 'string' && /^[a-z_]{1,60}$/.test(result.code) ? ' (' + result.code + ')' : '';
      throw Object.assign(fail(`ЮKassa вернула HTTP ${response.status}${code}.`,
        response.status >= 500 || response.status === 429 ? 503 : 409), {providerStatus: response.status});
    }
    return result;
  }
  return {
    async check() {
      let shop;
      try {
        shop = await request('/me');
      } catch (error) {
        // A regular merchant can verify Basic authentication using the payment list.
        // The settings endpoint is documented for specific products and partners.
        if (![400, 403, 404].includes(error.providerStatus)) throw error;
        const {items} = await request('/payments?limit=1');
        if (!Array.isArray(items) || items.some(p => p.test !== store.test || String(p.recipient?.account_id) !== store.shopId)) {
          throw fail('ЮKassa вернула данные другого магазина или режима.', 409);
        }
        return {shopId: store.shopId, test: store.test, fiscalization: null};
      }
      if (String(shop.account_id) !== store.shopId || shop.test !== store.test || shop.status !== 'enabled') {
        throw fail('Тип, ID или состояние магазина ЮKassa не совпадает с настройками.', 409);
      }
      return {shopId: store.shopId, test: store.test, fiscalization: shop.fiscalization?.enabled === true};
    },
    getPayment: id => request('/payments/' + id),
    getRefund: id => request('/refunds/' + id),
    listPayments: query => request('/payments?' + new URLSearchParams(query)),
    listRefunds: query => request('/refunds?' + new URLSearchParams(query)),
    createPayment: row => request('/payments', {
      amount: amount(row.amount_minor), capture: true,
      confirmation: {type: 'redirect', return_url: row.return_url},
      description: row.booking_id ? 'Бронирование №' + row.booking_id : 'Тестовый платёж Arkhyz Booking',
      metadata: {arkhyz_payment_id: row.id, arkhyz_booking_id: String(row.booking_id ?? 'sandbox')}
    }, row.id),
    createRefund: (p, row) => request('/refunds', {
      payment_id: p.external_id, amount: amount(row.amount_minor),
      description: row.reason, metadata: {arkhyz_refund_id: row.id}
    }, row.id)
  };
}

module.exports = {credentials, uuid, fail, parseRubles, amount, verifyPayment, verifyRefund, checkoutUrl, cancellation, createClient};
