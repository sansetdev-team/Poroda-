// Poroda — сервер сайта (Yandex Cloud Functions, Node.js 18+)
//
// Что умеет:
//   • оплата через ЮKassa и уведомления о заказах в Telegram;
//   • вход в админку по логину, паролю и коду из Google Authenticator;
//   • сотрудники с ролями «владелец» и «администратор»;
//   • публикация изменений сайта в GitHub (токен хранится только здесь);
//   • финансовые отчёты по платежам ЮKassa и ручным продажам.
//
// Переменные окружения:
//   SITE_URL        адрес сайта, например https://sansetdev-team.github.io/Poroda-
//   SESSION_SECRET  длинная случайная строка (40+ символов); НЕ менять после запуска
//   SETUP_CODE      код для создания первого владельца; после создания можно удалить
//   GH_TOKEN        fine-grained токен GitHub с правом Contents: Read and write на репозиторий сайта
//   GH_REPO         владелец/репозиторий, например sansetdev-team/Poroda-
//   GH_BRANCH       ветка (по умолчанию main)
//   YK_SHOP_ID      shopId ЮKassa
//   YK_SECRET       секретный ключ ЮKassa
//   TG_TOKEN        токен Telegram-бота для уведомлений о заказах
//   TG_CHAT_ID      id чата или группы для заказов
//   RECEIPT         "1", если в ЮKassa подключены чеки (54-ФЗ)
//   VAT_CODE        код НДС для чека (по умолчанию 1 — без НДС)

const crypto = require('crypto');
const env = process.env;
const SITE = (env.SITE_URL || '').replace(/\/+$/, '');
const ORIGIN = env.ALLOW_ORIGIN || (SITE ? new URL(SITE).origin : '*');
const GH_REPO = env.GH_REPO || '';
const GH_BRANCH = env.GH_BRANCH || 'main';
const YK = 'https://api.yookassa.ru/v3';
const SESSION_HOURS = 12;

/* ---------------- общие помощники ---------------- */
const headers = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};
const reply = (statusCode, obj) => ({ statusCode, headers, body: JSON.stringify(obj) });
class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const fail = (code, msg) => { throw new HttpError(code, msg); };
const html = (s) => String(s ?? '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
const clip = (s, n) => String(s ?? '').trim().slice(0, n);
const rub = (n) => new Intl.NumberFormat('ru-RU').format(n) + ' ₽';
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/* ---------------- ключи ---------------- */
function secret() {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) fail(500, 'На сервере не задан SESSION_SECRET (минимум 32 символа)');
  return env.SESSION_SECRET;
}
const kSession = () => crypto.createHmac('sha256', secret()).update('poroda/session').digest();
const kStore = () => crypto.createHmac('sha256', secret()).update('poroda/store').digest();

/* ---------------- GitHub ---------------- */
async function gh(path, opts = {}) {
  if (!env.GH_TOKEN || !GH_REPO) fail(500, 'На сервере не заданы GH_TOKEN и GH_REPO');
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'poroda-admin', ...(opts.headers || {}) },
  });
  if (r.status === 404) return null;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) fail(502, 'GitHub: ' + (j.message || r.status));
  return j;
}
async function ghGet(path) {
  const j = await gh(`${path}?ref=${encodeURIComponent(GH_BRANCH)}`);
  if (!j) return null;
  return { sha: j.sha, buf: Buffer.from(j.content || '', 'base64') };
}
async function ghPut(path, buf, message, sha) {
  return gh(path, {
    method: 'PUT',
    body: JSON.stringify({ message, branch: GH_BRANCH, content: Buffer.from(buf).toString('base64'), ...(sha ? { sha } : {}) }),
  });
}

/* ---------------- зашифрованное хранилище в репозитории ---------------- */
// Сотрудники и ручные продажи лежат в private/*.enc, зашифрованные AES-256-GCM.
// Без SESSION_SECRET их не прочитать, даже если репозиторий публичный.
const cache = new Map();
function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', kStore(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.from(Buffer.concat([iv, c.getAuthTag(), data]).toString('base64'));
}
function unseal(buf) {
  const raw = Buffer.from(buf.toString('utf8'), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', kStore(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
}
async function load(name, empty) {
  const c = cache.get(name);
  if (c && Date.now() - c.t < 20000) return { obj: structuredClone(c.obj), sha: c.sha };
  const f = await ghGet(`private/${name}.enc`);
  const obj = f ? unseal(f.buf) : empty;
  cache.set(name, { obj, sha: f?.sha, t: Date.now() });
  return { obj: structuredClone(obj), sha: f?.sha };
}
async function save(name, obj, sha, msg) {
  const r = await ghPut(`private/${name}.enc`, seal(obj), msg, sha);
  cache.set(name, { obj: structuredClone(obj), sha: r?.content?.sha, t: Date.now() });
}

/* ---------------- пароли и Google Authenticator ---------------- */
function hashPassword(pw, salt = crypto.randomBytes(16)) {
  const h = crypto.scryptSync(String(pw), salt, 32, { N: 16384, r: 8, p: 1 });
  return { salt: b64u(salt), hash: b64u(h) };
}
function checkPassword(pw, u) {
  const h = crypto.scryptSync(String(pw), Buffer.from(u.salt, 'base64url'), 32, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(h, Buffer.from(u.hash, 'base64url'));
}
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const byte of buf) { val = (val << 8) | byte; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(s) {
  let bits = 0, val = 0; const out = [];
  for (const ch of s.replace(/=+$/, '').toUpperCase()) {
    const i = B32.indexOf(ch); if (i < 0) continue;
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function hotp(key, counter) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}
const usedCodes = new Map();
function checkTotp(secretB32, code, login) {
  code = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return false;
  const key = b32decode(secretB32), step = Math.floor(Date.now() / 30000);
  for (const w of [0, -1, 1]) {
    if (safeEq(hotp(key, step + w), code)) {
      const k = `${login}:${step + w}`;
      if (usedCodes.has(k)) return false; // один код — один вход
      usedCodes.set(k, Date.now());
      for (const [kk, t] of usedCodes) if (Date.now() - t > 120000) usedCodes.delete(kk);
      return true;
    }
  }
  return false;
}
function newTotp(login) {
  const sec = b32encode(crypto.randomBytes(20));
  const label = encodeURIComponent(`Poroda:${login}`);
  return { secret: sec, otpauth: `otpauth://totp/${label}?secret=${sec}&issuer=Poroda&algorithm=SHA1&digits=6&period=30` };
}

/* ---------------- сессии ---------------- */
function issueToken(u) {
  const p = b64u(JSON.stringify({ l: u.login, v: u.ver, e: Date.now() + SESSION_HOURS * 3600e3 }));
  return `${p}.${b64u(crypto.createHmac('sha256', kSession()).update(p).digest())}`;
}
async function auth(event, roles) {
  const h = event.headers || {};
  const t = String(h.Authorization || h.authorization || '').replace(/^Bearer\s+/i, '');
  const [p, sig] = t.split('.');
  if (!p || !sig || !safeEq(sig, b64u(crypto.createHmac('sha256', kSession()).update(p).digest()))) fail(401, 'Войдите заново');
  const s = JSON.parse(Buffer.from(p, 'base64url').toString());
  if (Date.now() > s.e) fail(401, 'Сессия истекла — войдите заново');
  const { obj } = await load('users', { users: [] });
  const u = obj.users.find((x) => x.login === s.l);
  if (!u || !u.active || u.ver !== s.v) fail(401, 'Доступ закрыт — войдите заново');
  if (roles && !roles.includes(u.role)) fail(403, 'Недостаточно прав');
  return u;
}
const pub = (u) => ({ login: u.login, name: u.name, role: u.role, active: u.active, created: u.created });

/* ---------------- защита от подбора ---------------- */
const fails = new Map();
function guard(key) {
  const f = fails.get(key);
  if (f && f.until > Date.now()) fail(429, `Слишком много попыток. Попробуйте через ${Math.ceil((f.until - Date.now()) / 60000)} мин.`);
}
function failed(key) {
  const f = fails.get(key) || { n: 0, until: 0 };
  f.n += 1; if (f.n >= 5) { f.until = Date.now() + 15 * 60e3; f.n = 0; }
  fails.set(key, f);
}

/* ---------------- вход и сотрудники ---------------- */
const LOGIN_RE = /^[a-z0-9._-]{3,32}$/;
function validPassword(pw) { if (String(pw || '').length < 8) fail(400, 'Пароль — минимум 8 символов'); }

async function state() {
  const { obj } = await load('users', { users: [] });
  return reply(200, { setup: obj.users.length === 0 });
}

async function setup(b) {
  if (!env.SETUP_CODE) fail(403, 'Создание владельца выключено (нет SETUP_CODE)');
  guard('setup');
  if (!safeEq(String(b.code || ''), env.SETUP_CODE)) { failed('setup'); fail(403, 'Неверный код установки'); }
  const { obj, sha } = await load('users', { users: [] });
  if (obj.users.length) fail(409, 'Владелец уже создан — войдите');
  const login = String(b.login || '').toLowerCase().trim();
  if (!LOGIN_RE.test(login)) fail(400, 'Логин: 3–32 латинские буквы, цифры, точка, дефис');
  validPassword(b.password);
  const t = newTotp(login);
  obj.users.push({ login, name: clip(b.name, 60) || login, role: 'owner', active: true, ...hashPassword(b.password), totp: t.secret, ver: 1, created: new Date().toISOString(), createdBy: 'setup' });
  await save('users', obj, sha, 'Админка: первый владелец');
  return reply(200, { ok: true, ...t });
}

async function login(b, event) {
  const ip = event.requestContext?.identity?.sourceIp || 'ip';
  const lg = String(b.login || '').toLowerCase().trim();
  guard('ip:' + ip); guard('u:' + lg);
  const { obj } = await load('users', { users: [] });
  const u = obj.users.find((x) => x.login === lg);
  const ok = u && u.active && checkPassword(b.password || '', u) && checkTotp(u.totp, b.code, u.login);
  if (!ok) { failed('ip:' + ip); failed('u:' + lg); fail(401, 'Неверный логин, пароль или код'); }
  fails.delete('u:' + lg);
  return reply(200, { token: issueToken(u), user: pub(u), hours: SESSION_HOURS });
}

async function users(event) { await auth(event, ['owner']); const { obj } = await load('users', { users: [] }); return reply(200, { users: obj.users.map(pub) }); }

async function userCreate(b, event) {
  const me = await auth(event, ['owner']);
  const { obj, sha } = await load('users', { users: [] });
  const login = String(b.login || '').toLowerCase().trim();
  if (!LOGIN_RE.test(login)) fail(400, 'Логин: 3–32 латинские буквы, цифры, точка, дефис');
  if (obj.users.some((x) => x.login === login)) fail(409, 'Такой логин уже есть');
  validPassword(b.password);
  const role = b.role === 'owner' ? 'owner' : 'admin';
  const t = newTotp(login);
  obj.users.push({ login, name: clip(b.name, 60) || login, role, active: true, ...hashPassword(b.password), totp: t.secret, ver: 1, created: new Date().toISOString(), createdBy: me.login });
  await save('users', obj, sha, `Админка: добавлен сотрудник ${login}`);
  return reply(200, { ok: true, user: pub(obj.users.at(-1)), ...t });
}

function keepOwner(list) {
  if (!list.some((x) => x.role === 'owner' && x.active)) fail(400, 'Должен остаться хотя бы один активный владелец');
}

async function userUpdate(b, event) {
  const me = await auth(event, ['owner']);
  const { obj, sha } = await load('users', { users: [] });
  const u = obj.users.find((x) => x.login === b.login);
  if (!u) fail(404, 'Сотрудник не найден');
  let extra = {};
  if (b.op === 'delete') {
    if (u.login === me.login) fail(400, 'Нельзя удалить самого себя');
    obj.users = obj.users.filter((x) => x !== u); keepOwner(obj.users);
  } else {
    if (u.login === me.login && (b.active === false || (b.role && b.role !== 'owner'))) fail(400, 'Нельзя отключить себя или снять с себя роль владельца');
    if (typeof b.active === 'boolean') u.active = b.active;
    if (b.role) u.role = b.role === 'owner' ? 'owner' : 'admin';
    if (b.name) u.name = clip(b.name, 60);
    if (b.password) { validPassword(b.password); Object.assign(u, hashPassword(b.password)); }
    if (b.reset2fa) { const t = newTotp(u.login); u.totp = t.secret; extra = t; }
    keepOwner(obj.users);
    u.ver += 1; // закрываем все сессии этого сотрудника
  }
  await save('users', obj, sha, `Админка: изменён сотрудник ${b.login}`);
  return reply(200, { ok: true, ...extra });
}

async function myPassword(b, event) {
  const me = await auth(event);
  const { obj, sha } = await load('users', { users: [] });
  const u = obj.users.find((x) => x.login === me.login);
  if (!checkPassword(b.old || '', u)) fail(400, 'Текущий пароль неверный');
  validPassword(b.password);
  Object.assign(u, hashPassword(b.password)); u.ver += 1;
  await save('users', obj, sha, 'Админка: смена пароля');
  return reply(200, { ok: true, token: issueToken(u) });
}

/* ---------------- публикация сайта ---------------- */
async function upload(b, event) {
  await auth(event, ['owner', 'admin']);
  const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(String(b.dataUrl || ''));
  if (!m) fail(400, 'Нужна картинка JPEG, PNG или WebP');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 2.5e6) fail(400, 'Картинка больше 2,5 МБ');
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
  const name = (String(b.name || 'img').toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 40) || 'img') + '-' + Date.now().toString(36);
  const path = `img/uploads/${name}.${ext}`;
  await ghPut(path, buf, `Сайт: фото ${name}`);
  return reply(200, { path });
}

const OWNER_ONLY = ['payment', 'socials'];
async function publish(b, event) {
  const me = await auth(event, ['owner', 'admin']);
  const data = b.data;
  if (!data || typeof data !== 'object' || !Array.isArray(data.breeds)) fail(400, 'Неверные данные сайта');
  if (JSON.stringify(data).includes('data:image/')) fail(400, 'Сначала загрузите фото');
  const cur = await ghGet('data.json');
  const old = cur ? JSON.parse(cur.buf.toString('utf8')) : {};
  if (me.role !== 'owner') for (const k of OWNER_ONLY) if (old[k] !== undefined) data[k] = old[k];
  delete data.admin; // пароль в режиме сервера на сайте не хранится
  await ghPut('data.json', Buffer.from(JSON.stringify(data, null, 2)), `Сайт: обновление от ${me.name}`, cur?.sha);
  return reply(200, { ok: true, keptOwnerFields: me.role !== 'owner' });
}

/* ---------------- ЮKassa ---------------- */
async function yk(path, opts = {}) {
  if (!env.YK_SHOP_ID || !env.YK_SECRET) fail(500, 'ЮKassa не настроена');
  const a = 'Basic ' + Buffer.from(`${env.YK_SHOP_ID}:${env.YK_SECRET}`).toString('base64');
  const r = await fetch(YK + path, { ...opts, headers: { Authorization: a, 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) fail(502, j.description || `ЮKassa ответила ${r.status}`);
  return j;
}
async function tg(text) {
  if (!env.TG_TOKEN || !env.TG_CHAT_ID) return;
  try {
    await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
  } catch (e) { /* уведомление не должно ломать оплату */ }
}
function orderCard(m, title) {
  return [
    `<b>${title}</b>`, `Заказ: <b>${html(m.order)}</b>`,
    m.items ? m.items.split(';').map((l, i) => { const [br, sz, q] = l.split('|'); return `${i + 1}. ${html(br)}, ${html(sz)} — ${html(q)} шт.`; }).join('\n') + `\nВсего: ${html(m.qty)} шт.` : `Порода: ${html(m.breed)}\nРазмер: ${html(m.size)} × ${html(m.qty)}`,
    m.amount ? `Сумма: ${html(m.amount)}` : '', '',
    `👤 ${html(m.name)}`, `📞 ${html(m.phone)}`, `✉️ ${html(m.email)}`, m.tg ? `💬 ${html(m.tg)}` : '', '',
    `🚚 ${html(m.delivery)}`, `📍 ${html(m.city)}${m.zip ? ', ' + html(m.zip) : ''}`, `🏠 ${html(m.address)}`, m.comment ? `📝 ${html(m.comment)}` : '',
  ].filter((x) => x !== '').join('\n');
}
async function siteData() {
  if (!SITE) fail(500, 'Не задан SITE_URL');
  return (await fetch(`${SITE}/data.json?ts=${Date.now()}`)).json();
}

async function createPayment(b) {
  const data = await siteData();
  const P = data.payment || {};
  const price = Number(P.priceNum) || 0;
  if (price <= 0) fail(400, 'Цена не настроена');
  const sizes = String(data.constructor?.sizes || '').split(',').map((s) => s.trim()).filter(Boolean);
  // корзина: несколько футболок; старый формат (одна порода) тоже принимаем
  const raw = Array.isArray(b.items) && b.items.length ? b.items : [{ breedId: b.breedId, size: b.size, qty: b.qty }];
  if (raw.length > 20) fail(400, 'Слишком много позиций');
  const lines = raw.map((it) => {
    const br = (data.breeds || []).find((x) => x.id === it.breedId && x.visible !== false);
    if (!br) fail(400, 'Порода не найдена');
    if (!sizes.includes(it.size)) fail(400, 'Неверный размер');
    return { breed: br.name, size: it.size, qty: Math.min(10, Math.max(1, parseInt(it.qty, 10) || 1)) };
  });
  const qty = lines.reduce((t, x) => t + x.qty, 0);
  if (qty > 50) fail(400, 'Слишком много футболок в одном заказе');
  const del = (P.delivery || [])[Number(b.delivery)];
  if (!del) fail(400, 'Выберите доставку');
  const delPrice = Number(del.price) || 0;
  const m = {
    order: clip(b.order, 20) || 'P' + Date.now().toString(36).toUpperCase(),
    breed: clip(lines.map((x) => `${x.breed} ${x.size}${x.qty > 1 ? ' ×' + x.qty : ''}`).join('; '), 500),
    size: clip(lines.map((x) => x.size).join(', '), 200), qty: String(qty),
    items: clip(lines.map((x) => `${x.breed}|${x.size}|${x.qty}|${price}`).join(';'), 500),
    name: clip(b.name, 80), phone: clip(b.phone, 20), email: clip(b.email, 80), tg: clip(b.tg, 40),
    delivery: clip(del.name, 80), city: clip(b.city, 60), zip: clip(b.zip, 6), address: clip(b.address, 160), comment: clip(b.comment, 400),
  };
  if (m.name.length < 2 || m.phone.replace(/\D/g, '').length < 10 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m.email) || m.city.length < 2 || m.address.length < 4) fail(400, 'Заполните анкету полностью');
  const total = price * qty + delPrice;
  m.amount = rub(total);
  const body = {
    amount: { value: total.toFixed(2), currency: 'RUB' }, capture: true,
    confirmation: { type: 'redirect', return_url: `${SITE}/#paid` },
    description: clip(`Poroda ${m.order}: ${qty} шт. — ${m.breed}`, 128), metadata: m,
  };
  if (env.RECEIPT === '1') {
    const vat = Number(env.VAT_CODE || 1);
    const items = lines.map((x) => ({ description: clip(`Футболка Poroda «${x.breed}», размер ${x.size}`, 128), quantity: String(x.qty), amount: { value: price.toFixed(2), currency: 'RUB' }, vat_code: vat, payment_subject: 'commodity', payment_mode: 'full_payment' }));
    if (delPrice > 0) items.push({ description: clip(`Доставка: ${m.delivery}`, 128), quantity: '1', amount: { value: delPrice.toFixed(2), currency: 'RUB' }, vat_code: vat, payment_subject: 'service', payment_mode: 'full_payment' });
    body.receipt = { customer: { email: m.email }, items };
  }
  const pay = await yk('/payments', { method: 'POST', headers: { 'Idempotence-Key': crypto.randomUUID() }, body: JSON.stringify(body) });
  await tg(orderCard(m, '🧾 Новый заказ — ждёт оплаты'));
  return reply(200, { id: pay.id, confirmation_url: pay.confirmation?.confirmation_url });
}
async function webhook(b) {
  const id = b?.object?.id;
  if (!id) return reply(200, { ok: true });
  const pay = await yk(`/payments/${encodeURIComponent(id)}`); // перепроверяем платёж в ЮKassa
  const m = pay.metadata || {};
  m.amount = m.amount || `${pay.amount?.value} ₽`;
  if (pay.status === 'succeeded') await tg(orderCard(m, '✅ Заказ оплачен'));
  else if (pay.status === 'canceled') await tg(`❌ Оплата заказа <b>${html(m.order)}</b> отменена (${html(m.name)}, ${html(m.phone)})`);
  return reply(200, { ok: true });
}
async function payStatus(id) {
  if (!/^[\w-]{10,60}$/.test(id || '')) fail(400, 'Неверный id');
  const pay = await yk(`/payments/${id}`);
  return reply(200, { status: pay.status, paid: pay.paid });
}

/* ---------------- финансы ---------------- */
async function ykList(kind, from, to, status) {
  const out = []; let cursor = '';
  for (let i = 0; i < 30; i++) {
    const q = new URLSearchParams({ limit: '100', 'created_at.gte': from, 'created_at.lt': to, status });
    if (cursor) q.set('cursor', cursor);
    const j = await yk(`/${kind}?${q}`);
    out.push(...(j.items || []));
    if (!j.next_cursor) break; cursor = j.next_cursor;
  }
  return out;
}
const num = (v) => Math.round((Number(v) || 0) * 100) / 100;

async function report(b, event) {
  await auth(event, ['owner']);
  const from = new Date(b.from), to = new Date(b.to);
  if (isNaN(from) || isNaN(to) || to <= from) fail(400, 'Неверный период');
  if (to - from > 400 * 864e5) fail(400, 'Период — не больше 400 дней');
  const F = from.toISOString(), T = to.toISOString();
  const ykOn = !!(env.YK_SHOP_ID && env.YK_SECRET);
  const [pays, refunds, salesStore] = await Promise.all([
    ykOn ? ykList('payments', F, T, 'succeeded') : [],
    ykOn ? ykList('refunds', F, T, 'succeeded') : [],
    load('sales', { sales: [] }),
  ]);
  const rows = pays.map((p) => ({
    id: p.id, source: 'online', date: p.captured_at || p.created_at, order: p.metadata?.order || '',
    buyer: p.metadata?.name || '', breed: p.metadata?.breed || '', size: p.metadata?.size || '', qty: Number(p.metadata?.qty) || 1,
    delivery: p.metadata?.delivery || '', city: p.metadata?.city || '', itemsRaw: p.metadata?.items || '',
    amount: num(p.amount?.value), income: num(p.income_amount?.value ?? p.amount?.value), refunded: num(p.refunded_amount?.value), method: p.payment_method?.type || 'online',
  }));
  const manual = salesStore.obj.sales.filter((s) => s.date >= F && s.date < T).map((s) => ({ ...s, source: 'manual', income: s.amount, refunded: 0 }));
  const all = [...rows, ...manual].sort((a, b2) => (a.date < b2.date ? 1 : -1));
  const sum = (arr, k) => num(arr.reduce((t, r) => t + (Number(r[k]) || 0), 0));
  const refundTotal = num(refunds.reduce((t, r) => t + (Number(r.amount?.value) || 0), 0));
  // позиции: заказ из корзины раскладываем по футболкам, чтобы считать породы и размеры честно
  const linesOf = (r) => {
    if (r.itemsRaw) {
      const ls = r.itemsRaw.split(';').map((l) => { const [breed, size, q, pr] = l.split('|'); return { breed, size, qty: Number(q) || 1, amount: (Number(pr) || 0) * (Number(q) || 1) }; });
      const sumL = ls.reduce((t, x) => t + x.amount, 0) || 1;
      return ls.map((x) => ({ ...x, amount: num(r.amount * x.amount / sumL) })); // доставка распределяется пропорционально
    }
    return [{ breed: r.breed, size: r.size, qty: r.qty || 1, amount: r.amount }];
  };
  const group = (k) => {
    const m = new Map();
    const src = k === 'delivery' ? all.map((r) => [{ delivery: r.delivery, qty: r.qty || 1, amount: r.amount }]) : all.map(linesOf);
    for (const ls of src) {
      const seen = new Set();
      for (const r of ls) { const key = r[k] || '—'; const g = m.get(key) || { key, orders: 0, items: 0, amount: 0 }; if (!seen.has(key)) { g.orders += 1; seen.add(key); } g.items += r.qty || 1; g.amount = num(g.amount + r.amount); m.set(key, g); }
    }
    return [...m.values()].sort((a, b2) => b2.amount - a.amount);
  };
  const byDay = new Map();
  for (const r of all) { const d = String(r.date).slice(0, 10); byDay.set(d, num((byDay.get(d) || 0) + r.amount)); }
  const gross = sum(all, 'amount'), income = sum(all, 'income');
  return reply(200, {
    period: { from: F, to: T }, yookassa: ykOn,
    totals: {
      gross, online: sum(rows, 'amount'), manual: sum(manual, 'amount'),
      fee: num(sum(rows, 'amount') - sum(rows, 'income')), refunds: refundTotal, net: num(income - refundTotal),
      orders: all.length, items: all.reduce((t, r) => t + (r.qty || 1), 0), avg: all.length ? num(gross / all.length) : 0,
    },
    byBreed: group('breed'), bySize: group('size'), byDelivery: group('delivery'),
    byDay: [...byDay.entries()].sort().map(([day, amount]) => ({ day, amount })),
    rows: all.slice(0, 1000),
  });
}

async function saleAdd(b, event) {
  const me = await auth(event, ['owner']);
  const amount = num(b.amount);
  if (!(amount > 0)) fail(400, 'Укажите сумму');
  const d = new Date(b.date || Date.now()); if (isNaN(d)) fail(400, 'Неверная дата');
  const { obj, sha } = await load('sales', { sales: [] });
  const s = {
    id: 'M' + Date.now().toString(36).toUpperCase(), date: d.toISOString(), amount,
    breed: clip(b.breed, 60), size: clip(b.size, 10), qty: Math.max(1, parseInt(b.qty, 10) || 1),
    buyer: clip(b.buyer, 80), method: clip(b.method, 40) || 'перевод', delivery: clip(b.delivery, 80), comment: clip(b.comment, 200), by: me.login,
  };
  obj.sales.push(s);
  await save('sales', obj, sha, 'Финансы: ручная продажа');
  return reply(200, { ok: true, sale: s });
}
async function saleDelete(b, event) {
  await auth(event, ['owner']);
  const { obj, sha } = await load('sales', { sales: [] });
  const n = obj.sales.length; obj.sales = obj.sales.filter((s) => s.id !== b.id);
  if (obj.sales.length === n) fail(404, 'Продажа не найдена');
  await save('sales', obj, sha, 'Финансы: удалена ручная продажа');
  return reply(200, { ok: true });
}

/* ---------------- маршруты ---------------- */
const routes = {
  state: () => state(),
  setup: (b) => setup(b),
  login: (b, e) => login(b, e),
  me: async (b, e) => reply(200, { user: pub(await auth(e)) }),
  users: (b, e) => users(e),
  userCreate: (b, e) => userCreate(b, e),
  userUpdate: (b, e) => userUpdate(b, e),
  myPassword: (b, e) => myPassword(b, e),
  upload: (b, e) => upload(b, e),
  publish: (b, e) => publish(b, e),
  report: (b, e) => report(b, e),
  saleAdd: (b, e) => saleAdd(b, e),
  saleDelete: (b, e) => saleDelete(b, e),
  webhook: (b) => webhook(b),
};

module.exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return reply(204, {});
  const q = event.queryStringParameters || {};
  let body = {};
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body;
    body = JSON.parse(raw || '{}');
  } catch (e) { /* пустое тело */ }
  try {
    if (q.action === 'status') return await payStatus(q.id);
    if (q.action && routes[q.action]) return await routes[q.action](body, event);
    if (!q.action && event.httpMethod === 'POST') return await createPayment(body);
    return reply(200, { ok: true, service: 'poroda' });
  } catch (e) {
    return reply(e.code || 400, { error: e.message });
  }
};

// для тестов
module.exports._t = { hotp, b32decode, b32encode, seal, unseal };
