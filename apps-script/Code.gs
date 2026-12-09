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
            'Доставка', 'Город', 'Индекс', 'Адрес', 'Комментарий', 'Сумма', 'Оплата', 'Заметка', 'Обновлён'];
var KEYS = ['id', 'created', 'status', 'breed', 'size', 'qty', 'name', 'phone', 'email', 'tg',
            'delivery', 'city', 'zip', 'address', 'comment', 'total', 'payment', 'note', 'updated'];
var STATUSES = ['Новый', 'В работе', 'Оплачен', 'Отправлен', 'Выполнен', 'Отменён'];

function doGet() { return out_({ ok: true, service: 'poroda-orders' }); }

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    var b = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var P = PropertiesService.getScriptProperties();
    if (b.action === 'create') return out_(create_(b.order || {}, P));
    var key = P.getProperty('ADMIN_KEY');
    if (!key) return out_({ error: 'В свойствах скрипта не задан ADMIN_KEY' });
    if (!b.key || String(b.key) !== key) return out_({ error: 'Неверный ключ доступа к заказам' });
    if (b.action === 'list') return out_(list_());
    if (b.action === 'update') return out_(update_(b));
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

function sheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET);
  if (!sh) {
    sh = ss.insertSheet(SHEET);
    sh.appendRow(HEAD);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, HEAD.length).setFontWeight('bold');
  }
  return sh;
}

// Текст в ячейке: обрезаем и не даём таблице принять его за формулу
function cell_(v, n) {
  var s = String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim().slice(0, n || 200);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function create_(o, P) {
  if (o.website) return { ok: true, id: 'X' }; // ловушка для спам-ботов
  // не больше 30 заказов за 10 минут — защита от спама
  var cache = CacheService.getScriptCache();
  var n = Number(cache.get('rate') || 0);
  if (n >= 30) return { error: 'Слишком много заказов подряд. Попробуйте через несколько минут или напишите нам в Telegram.' };
  cache.put('rate', String(n + 1), 600);

  var name = cell_(o.name, 80), phone = cell_(o.phone, 24), email = cell_(o.email, 80);
  if (name.length < 2 || phone.replace(/\D/g, '').length < 10) return { error: 'Заполните имя и телефон' };

  var id = 'P' + new Date().getTime().toString(36).toUpperCase().slice(-6);
  var now = new Date();
  var row = [id, now, 'Новый', cell_(o.breed, 60), cell_(o.size, 10), Math.max(1, Math.min(10, parseInt(o.qty, 10) || 1)),
             name, "'" + phone.replace(/^'/, ''), email, cell_(o.tg, 40), cell_(o.deliveryName, 80), cell_(o.city, 60),
             cell_(o.zip, 8), cell_(o.address, 160), cell_(o.comment, 400), Number(o.total) || 0,
             cell_(o.payment || 'не оплачен', 40), '', now];
  sheet_().appendRow(row);

  var tgToken = P.getProperty('TG_TOKEN'), tgChat = P.getProperty('TG_CHAT_ID');
  if (tgToken && tgChat) {
    var t = [
      '🧾 Новый заказ ' + id,
      'Порода: ' + row[3], 'Размер: ' + row[4] + ' × ' + row[5],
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
      sh.getRange(r, 19).setValue(new Date());
      return { ok: true };
    }
  }
  return { error: 'Заказ не найден' };
}
