/**
 * Poroda — приём заказов в Google Таблицу (Google Apps Script)
 *
 * Сайт отправляет сюда анкету покупателя, скрипт добавляет строку на лист «Заказы»
 * и (по желанию) присылает уведомление в Telegram. Админка сайта читает и меняет
 * заказы по секретному ключу.
 *
 * Свойства скрипта (Настройки проекта → Свойства скрипта):
 *   ADMIN_KEY   — длинный секретный ключ для админки (обязательно)
 *   TG_TOKEN    — токен Telegram-бота (необязательно)
 *   TG_CHAT_ID  — id чата или группы для заказов (необязательно)
 */

var SHEET = 'Заказы';
var HEAD = ['№', 'Дата', 'Статус', 'Порода', 'Размер', 'Кол-во', 'Имя', 'Телефон', 'Email', 'Telegram',
            'Доставка', 'Город', 'Индекс', 'Адрес', 'Комментарий', 'Сумма', 'Оплата', 'Заметка', 'Обновлён', 'Трек-номер', 'Язык'];
var KEYS = ['id', 'created', 'status', 'breed', 'size', 'qty', 'name', 'phone', 'email', 'tg',
            'delivery', 'city', 'zip', 'address', 'comment', 'total', 'payment', 'note', 'updated', 'track', 'lang'];
var BOWLS = 'Миски — предзаказ';
var BOWL_HEAD = ['Дата', 'Кличка', 'Цвет', 'Имя', 'Контакт', 'Комментарий', 'Статус'];
var STATUSES = ['Новый', 'В работе', 'Оплачен', 'Отправлен', 'Выполнен', 'Отменён'];

function doGet() { return out_({ ok: true, service: 'poroda-orders' }); }

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    var b = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var P = PropertiesService.getScriptProperties();
    if (b.action === 'create') return out_(create_(b.order || {}, P));
    if (b.action === 'track') return out_(track_(b));
    if (b.action === 'preorder') return out_(preorder_(b.preorder || {}, P));
    var key = P.getProperty('ADMIN_KEY');
    if (!key) return out_({ error: 'В свойствах скрипта не задан ADMIN_KEY' });
    if (!b.key || String(b.key) !== key) return out_({ error: 'Неверный ключ доступа к заказам' });
    if (b.action === 'list') return out_(list_());
    if (b.action === 'update') return out_(update_(b));
    if (b.action === 'preorders') return out_(preorders_());
    return out_({ error: 'Неизвестное действие' });
  } catch (err) {
    return out_({ error: String((err && err.message) || err) });
  } finally {
    lock.releaseLock();
  }
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function sheet_(name, head) {
  name = name || SHEET; head = head || HEAD;
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(head);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, head.length).setFontWeight('bold');
  }
  return sh;
}

// не больше n событий за 10 минут
function rate_(key, n) {
  var cache = CacheService.getScriptCache();
  var c = Number(cache.get(key) || 0);
  if (c >= n) return false;
  cache.put(key, String(c + 1), 600);
  return true;
}

// Текст в ячейке: обрезаем и не даём таблице принять его за формулу
function cell_(v, n) {
  var s = String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim().slice(0, n || 200);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function create_(o, P) {
  if (o.website) return { ok: true, id: 'X' }; // ловушка для спам-ботов
  if (!rate_('rate', 30)) return { error: 'Слишком много заказов подряд. Попробуйте через несколько минут или напишите нам в Telegram.' };

  var name = cell_(o.name, 80), phone = cell_(o.phone, 24), email = cell_(o.email, 80);
  if (name.length < 2 || phone.replace(/\D/g, '').length < 10) return { error: 'Заполните имя и телефон' };

  var id = 'P' + new Date().getTime().toString(36).toUpperCase().slice(-6);
  var now = new Date();
  var row = [id, now, 'Новый', cell_(o.breed, 400), cell_(o.size, 80), Math.max(1, Math.min(100, parseInt(o.qty, 10) || 1)),
             name, "'" + phone.replace(/^'/, ''), email, cell_(o.tg, 40), cell_(o.deliveryName, 80), cell_(o.city, 60),
             cell_(o.zip, 8), cell_(o.address, 160), cell_(o.comment, 400), Number(o.total) || 0,
             cell_(o.payment || 'не оплачен', 40), '', now, '', cell_(o.lang || 'ru', 4)];
  sheet_().appendRow(row);

  var tgToken = P.getProperty('TG_TOKEN'), tgChat = P.getProperty('TG_CHAT_ID');
  if (tgToken && tgChat) {
    var t = [
      '🧾 Новый заказ ' + id,
      (o.items && o.items.length ? o.items.map(function (x, i) { return (i + 1) + '. ' + cell_(x.breed, 60) + ', ' + cell_(x.size, 10) + ' — ' + (parseInt(x.qty, 10) || 1) + ' шт.'; }).join('\n') + '\nВсего: ' + row[5] + ' шт.' : 'Порода: ' + row[3] + '\nРазмер: ' + row[4] + ' × ' + row[5]),
      row[15] ? 'Сумма: ' + row[15] + ' ₽' : '',
      '', '👤 ' + name, '📞 ' + phone, email ? '✉️ ' + email : '', row[9] ? '💬 ' + row[9] : '',
      '', '🚚 ' + row[10], '📍 ' + row[11] + (row[12] ? ', ' + row[12] : ''), '🏠 ' + row[13], row[14] ? '📝 ' + row[14] : ''
    ].filter(function (x) { return x !== ''; }).join('\n');
    try {
      UrlFetchApp.fetch('https://api.telegram.org/bot' + tgToken + '/sendMessage', {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        payload: JSON.stringify({ chat_id: tgChat, text: t, disable_web_page_preview: true })
      });
    } catch (e) { /* уведомление не должно мешать заказу */ }
  }
  return { ok: true, id: id };
}

function list_() {
  var sh = sheet_();
  var last = sh.getLastRow();
  if (last < 2) return { orders: [], statuses: STATUSES };
  var vals = sh.getRange(2, 1, last - 1, KEYS.length).getValues();
  var orders = vals.map(function (r) {
    var o = {};
    KEYS.forEach(function (k, i) {
      var v = r[i];
      o[k] = v instanceof Date ? v.toISOString() : (typeof v === 'string' ? v.replace(/^'/, '') : v);
    });
    return o;
  }).filter(function (o) { return o.id; }).reverse();
  return { orders: orders.slice(0, 3000), statuses: STATUSES };
}

function update_(b) {
  var sh = sheet_();
  var last = sh.getLastRow();
  if (last < 2) return { error: 'Заказ не найден' };
  var ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === String(b.id)) {
      var r = i + 2;
      if (b.status) {
        if (STATUSES.indexOf(b.status) < 0) return { error: 'Неверный статус' };
        sh.getRange(r, 3).setValue(b.status);
      }
      if (b.note !== undefined) sh.getRange(r, 18).setValue(cell_(b.note, 300));
      if (b.payment !== undefined) sh.getRange(r, 17).setValue(cell_(b.payment, 40));
      if (b.track !== undefined) sh.getRange(r, 20).setValue(cell_(b.track, 60));
      sh.getRange(r, 19).setValue(new Date());
      return { ok: true };
    }
  }
  return { error: 'Заказ не найден' };
}

// Публичная проверка статуса: номер заказа + последние 4 цифры телефона
function track_(b) {
  if (!rate_('track', 120)) return { error: 'Слишком много запросов. Попробуйте позже.' };
  var id = String(b.id || '').trim().toUpperCase(), d4 = String(b.phone4 || '').replace(/\D/g, '');
  if (!/^P[0-9A-Z]{4,10}$/.test(id) || d4.length !== 4) return { error: 'Укажите номер заказа и 4 последние цифры телефона' };
  var sh = sheet_(), last = sh.getLastRow();
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, KEYS.length).getValues();
    for (var i = 0; i < vals.length; i++) {
      var r = vals[i];
      if (String(r[0]).toUpperCase() === id && String(r[7]).replace(/\D/g, '').slice(-4) === d4) {
        return { ok: true, id: r[0], status: r[2], created: r[1] instanceof Date ? r[1].toISOString() : r[1],
                 breed: r[3], size: r[4], qty: r[5], delivery: r[10], track: String(r[19] || '').replace(/^'/, '') };
      }
    }
  }
  return { error: 'Заказ не найден. Проверьте номер и цифры телефона' };
}

// Предзаказ именных мисок
function preorder_(o, P) {
  if (o.website) return { ok: true };
  if (!rate_('pre', 30)) return { error: 'Слишком много заявок подряд. Попробуйте позже.' };
  var pet = cell_(o.pet, 30), contact = cell_(o.contact, 60);
  if (pet.length < 1 || contact.length < 4) return { error: 'Укажите кличку и контакт для связи' };
  var row = [new Date(), pet, cell_(o.color, 30), cell_(o.name, 60), contact, cell_(o.comment, 200), 'Новый'];
  sheet_(BOWLS, BOWL_HEAD).appendRow(row);
  var tgToken = P.getProperty('TG_TOKEN'), tgChat = P.getProperty('TG_CHAT_ID');
  if (tgToken && tgChat) {
    try {
      UrlFetchApp.fetch('https://api.telegram.org/bot' + tgToken + '/sendMessage', {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        payload: JSON.stringify({ chat_id: tgChat, text: '🥣 Предзаказ миски\nКличка: ' + pet + '\nЦвет: ' + row[2] + '\n👤 ' + row[3] + '\n📞 ' + contact + (row[5] ? '\n📝 ' + row[5] : '') })
      });
    } catch (e) {}
  }
  return { ok: true };
}

function preorders_() {
  var sh = sheet_(BOWLS, BOWL_HEAD), last = sh.getLastRow();
  if (last < 2) return { preorders: [] };
  var vals = sh.getRange(2, 1, last - 1, BOWL_HEAD.length).getValues();
  return { preorders: vals.map(function (r) {
    return { created: r[0] instanceof Date ? r[0].toISOString() : r[0], pet: r[1], color: r[2], name: r[3], contact: String(r[4]).replace(/^'/, ''), comment: r[5], status: r[6] };
  }).reverse() };
}
