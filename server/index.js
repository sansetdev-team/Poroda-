// Poroda — сервер оплаты (Yandex Cloud Functions, Node.js 18+)
// Создаёт платёж в ЮKassa, присылает заказ в Telegram и принимает уведомления об оплате.
//
// Переменные окружения функции:
//   YK_SHOP_ID     — shopId магазина ЮKassa
//   YK_SECRET      — секретный ключ ЮKassa (live_… или test_…)
//   SITE_URL       — адрес сайта, например https://sansetdev-team.github.io/Poroda-
//   TG_TOKEN       — токен Telegram-бота для уведомлений о заказах
//   TG_CHAT_ID     — id чата или группы, куда слать заказы
//   RECEIPT        — "1", если в ЮKassa подключены чеки (54-ФЗ); иначе не задавать
//   VAT_CODE       — код НДС для чека (по умолчанию 1 — без НДС)
//   ALLOW_ORIGIN   — с какого сайта принимать запросы (по умолчанию origin из SITE_URL)

const crypto = require('crypto');
const YK = 'https://api.yookassa.ru/v3';
const env = process.env;
const SITE = (env.SITE_URL || '').replace(/\/+$/, '');
const ORIGIN = env.ALLOW_ORIGIN || (SITE ? new URL(SITE).origin : '*');

const headers = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json; charset=utf-8',
};
const reply = (statusCode, obj) => ({ statusCode, headers, body: JSON.stringify(obj) });
const html = (s) => String(s ?? '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
const clip = (s, n) => String(s ?? '').trim().slice(0, n);
const rub = (n) => new Intl.NumberFormat('ru-RU').format(n) + ' ₽';

async function yk(path, opts = {}) {
  const auth = 'Basic ' + Buffer.from(`${env.YK_SHOP_ID}:${env.YK_SECRET}`).toString('base64');
  const r = await fetch(YK + path, {
    ...opts,
    headers: { Authorization: auth, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.description || `ЮKassa ответила ${r.status}`);
  return j;
}

async function tg(text) {
  if (!env.TG_TOKEN || !env.TG_CHAT_ID) return;
  try {
    await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
  } catch (e) { /* уведомление не должно ломать оплату */ }
}

function orderCard(m, title) {
  return [
    `<b>${title}</b>`,
    `Заказ: <b>${html(m.order)}</b>`,
    `Порода: ${html(m.breed)}`,
    `Размер: ${html(m.size)} × ${html(m.qty)}`,
    m.amount ? `Сумма: ${html(m.amount)}` : '',
    '',
    `👤 ${html(m.name)}`,
    `📞 ${html(m.phone)}`,
    `✉️ ${html(m.email)}`,
    m.tg ? `💬 ${html(m.tg)}` : '',
    '',
    `🚚 ${html(m.delivery)}`,
    `📍 ${html(m.city)}${m.zip ? ', ' + html(m.zip) : ''}`,
    `🏠 ${html(m.address)}`,
    m.comment ? `📝 ${html(m.comment)}` : '',
  ].filter((x) => x !== '').join('\n');
}

async function createPayment(b) {
  if (!SITE) throw new Error('Не задан SITE_URL');
  // Цены и список пород берём с опубликованного сайта — так их нельзя подменить из браузера
  const data = await (await fetch(`${SITE}/data.json?ts=${Date.now()}`)).json();
  const P = data.payment || {};
  const price = Number(P.priceNum) || 0;
  if (price <= 0) throw new Error('Цена не настроена');

  const breed = (data.breeds || []).find((x) => x.id === b.breedId && x.visible !== false);
  if (!breed) throw new Error('Порода не найдена');
  const sizes = String(data.constructor?.sizes || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!sizes.includes(b.size)) throw new Error('Неверный размер');
  const qty = Math.min(10, Math.max(1, parseInt(b.qty, 10) || 1));
  const del = (P.delivery || [])[Number(b.delivery)];
  if (!del) throw new Error('Выберите доставку');
  const delPrice = Number(del.price) || 0;

  const m = {
    order: clip(b.order, 20) || 'P' + Date.now().toString(36).toUpperCase(),
    breed: breed.name, size: b.size, qty: String(qty),
    name: clip(b.name, 80), phone: clip(b.phone, 20), email: clip(b.email, 80), tg: clip(b.tg, 40),
    delivery: clip(del.name, 80), city: clip(b.city, 60), zip: clip(b.zip, 6),
    address: clip(b.address, 160), comment: clip(b.comment, 400),
  };
  if (m.name.length < 2 || m.phone.replace(/\D/g, '').length < 10 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m.email)
      || m.city.length < 2 || m.address.length < 4) throw new Error('Заполните анкету полностью');

  const total = price * qty + delPrice;
  m.amount = rub(total);

  const body = {
    amount: { value: total.toFixed(2), currency: 'RUB' },
    capture: true,
    confirmation: { type: 'redirect', return_url: `${SITE}/#paid` },
    description: clip(`Poroda ${m.order}: ${m.breed}, ${m.size} × ${qty}`, 128),
    metadata: m,
  };
  if (env.RECEIPT === '1') {
    const vat = Number(env.VAT_CODE || 1);
    const items = [{
      description: clip(`Футболка Poroda «${m.breed}», размер ${m.size}`, 128),
      quantity: String(qty), amount: { value: price.toFixed(2), currency: 'RUB' },
      vat_code: vat, payment_subject: 'commodity', payment_mode: 'full_payment',
    }];
    if (delPrice > 0) items.push({
      description: clip(`Доставка: ${m.delivery}`, 128), quantity: '1',
      amount: { value: delPrice.toFixed(2), currency: 'RUB' },
      vat_code: vat, payment_subject: 'service', payment_mode: 'full_payment',
    });
    body.receipt = { customer: { email: m.email }, items };
  }

  const pay = await yk('/payments', {
    method: 'POST',
    headers: { 'Idempotence-Key': crypto.randomUUID() },
    body: JSON.stringify(body),
  });
  await tg(orderCard(m, '🧾 Новый заказ — ждёт оплаты'));
  return reply(200, { id: pay.id, confirmation_url: pay.confirmation?.confirmation_url });
}

async function webhook(b) {
  const id = b?.object?.id;
  if (!id) return reply(200, { ok: true });
  // Не доверяем телу уведомления: перепроверяем платёж напрямую в ЮKassa
  const pay = await yk(`/payments/${encodeURIComponent(id)}`);
  const m = pay.metadata || {};
  m.amount = m.amount || `${pay.amount?.value} ₽`;
  if (pay.status === 'succeeded') await tg(orderCard(m, '✅ Заказ оплачен'));
  else if (pay.status === 'canceled') await tg(`❌ Оплата заказа <b>${html(m.order)}</b> отменена (${html(m.name)}, ${html(m.phone)})`);
  return reply(200, { ok: true });
}

async function status(id) {
  if (!/^[\w-]{10,60}$/.test(id || '')) throw new Error('Неверный id');
  const pay = await yk(`/payments/${id}`);
  return reply(200, { status: pay.status, paid: pay.paid });
}

module.exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return reply(204, {});
  const q = event.queryStringParameters || {};
  let body = {};
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body;
    body = JSON.parse(raw || '{}');
  } catch (e) { /* пустое тело */ }
  try {
    if (q.action === 'webhook') return await webhook(body);
    if (q.action === 'status') return await status(q.id);
    if (event.httpMethod === 'POST') return await createPayment(body);
    return reply(200, { ok: true, service: 'poroda-payments' });
  } catch (e) {
    return reply(400, { error: e.message });
  }
};
