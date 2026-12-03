const {test} = require('node:test');
const assert = require('node:assert/strict');
const {credentials, parseRubles, amount, verifyPayment, verifyRefund, checkoutUrl, createClient} = require('../src/payments/yookassa-client');

const config = {
  apiProvider: 'yookassa', publicUrl: 'https://booking.example',
  yookassa: {test: {shopId: '1554031', key: 'test_fixture'}, live: {shopId: '12345', key: 'live_fixture'}}
};
const row = {id: '11111111-1111-4111-8111-111111111111', external_id: '22222222-2222-4222-8222-222222222222',
  mode: 'test', shop_id: '1554031', currency: 'RUB', amount_minor: '12050', booking_id: '49',
  return_url: 'https://booking.example/mini/'};
const payment = {
  id: row.external_id, test: true, recipient: {account_id: row.shop_id}, status: 'pending', paid: false,
  metadata: {arkhyz_payment_id: row.id, arkhyz_booking_id: row.booking_id}, amount: amount(row.amount_minor),
  confirmation: {confirmation_url: 'https://yoomoney.ru/checkout'}
};

test('test credentials cannot enable the live store', () => {
  assert.equal(credentials(config, 'test').test, true);
  assert.equal(credentials(config, 'live').test, false);
  for (const live of [{shopId: '1554031', key: 'live_fixture'}, {shopId: '12345', key: 'test_fixture'}]) {
    assert.equal(credentials({...config, yookassa: {...config.yookassa, live}}, 'live'), null);
  }
});

test('kopecks are validated without floating point arithmetic', () => {
  assert.equal(parseRubles(' 120,50 '), 12050);
  assert.deepEqual(amount('12050'), {value: '120.50', currency: 'RUB'});
  for (const input of ['0.99', '1e3', '2.001', '-5', 100]) assert.throws(() => parseRubles(input));
});

test('payment verification binds the amount, currency, booking, store, test flag and paid status', () => {
  assert.equal(verifyPayment(payment, row), payment);
  for (const bad of [{test:false}, {recipient:{account_id:'1'}}, {metadata:{}}, {amount:amount(12049)},
    {amount:{...payment.amount,currency:'USD'}}, {id:row.id}, {status:'succeeded'}, {status:'other'}]) {
    assert.throws(() => verifyPayment({...payment, ...bad}, row), {status:422});
  }
});

test('checkout URL stays on a trusted HTTPS provider domain', () => {
  assert.equal(checkoutUrl(payment), payment.confirmation.confirmation_url);
  for (const url of ['https://yoomoney.ru.example/pay', 'http://yoomoney.ru/pay', 'https://user@yoomoney.ru/pay']) {
    assert.throws(() => checkoutUrl({...payment,confirmation:{confirmation_url:url}}), {status:422});
  }
});

test('partial refund verification binds the original payment and reserved amount', () => {
  const refundRow = {amount_minor: '2030'};
  const refund = {id:row.id,payment_id:row.external_id,status:'succeeded',amount:amount(2030)};
  assert.equal(verifyRefund(refund, row, refundRow), 2030);
  assert.throws(() => verifyRefund({...refund, amount:amount(2029)}, row, refundRow));
  assert.throws(() => verifyRefund({...refund, payment_id:row.id}, row, refundRow));
});

test('API verifies the store without creating a payment and posts using durable idempotency keys', async () => {
  const requests = [];
  const client = createClient(credentials(config, 'test'), async (url, opts) => {
    requests.push({url, opts});
    return {ok:true,json:async()=>url.endsWith('/me')?{account_id:row.shop_id,test:true,status:'enabled'}:{}};
  });
  assert.equal((await client.check()).shopId, row.shop_id);
  await client.createPayment(row);
  await client.createPayment(row);
  const refund = {id:row.external_id,amount_minor:'2030',reason:'Fixture refund'};
  await client.createRefund(row,refund);
  const [, first, second, last] = requests;
  assert.equal(first.opts.headers['Idempotence-Key'], row.id);
  assert.deepEqual(first.opts.body, second.opts.body);
  assert.equal(first.opts.headers.Authorization, 'Basic '+Buffer.from('1554031:test_fixture').toString('base64'));
  const body = JSON.parse(first.opts.body);
  assert.equal(body.capture, true);
  assert.deepEqual(body.amount, payment.amount);
  assert.equal(last.opts.headers['Idempotence-Key'], refund.id);
  assert.equal(JSON.parse(last.opts.body).payment_id, row.external_id);
});

test('ordinary shops can verify credentials with the payment list when /me is unavailable', async () => {
  const requests = [];
  const client = createClient(credentials(config, 'test'), async url => {
    requests.push(url);
    return url.endsWith('/me') ? {ok:false,status:403,json:async()=>({code:'forbidden'})}
      : {ok:true,status:200,json:async()=>({items:[payment]})};
  });
  assert.equal((await client.check()).fiscalization, null);
  assert.equal(requests[1], 'https://api.yookassa.ru/v3/payments?limit=1');
});
