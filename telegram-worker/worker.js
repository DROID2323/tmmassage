/**
 * TM MASSAGE — онлайн-запис: вільні години на сайті + керування кнопками в Telegram.
 *
 * Працює безкоштовно на Cloudflare Workers + D1 (база даних). Секрети зберігаються лише
 * в налаштуваннях Cloudflare і ніколи не потрапляють у код сайту на GitHub.
 *
 * Налаштування воркера:
 *   TELEGRAM_BOT_TOKEN — Secret: токен бота від @BotFather
 *   TELEGRAM_CHAT_ID   — Secret: куди надсилати заявки (id чату або групи). Лише з цього чату працюють кнопки
 *   ALLOWED_ORIGINS    — Text: адреси сайту через кому
 *   DB                 — Binding → D1 database: база записів (таблиці створюються самі)
 * Після вставлення коду один раз відкрийте в браузері адресу воркера з /setup у кінці.
 * Без DB воркер працює по-старому: просто пересилає заявки.
 */

// ---- Правила запису: можна змінювати ----
const HOURS = { 1: [8, 17], 2: [8, 17], 3: [8, 17], 4: [8, 17], 5: [8, 17], 6: [9, 16], 0: [9, 13] }; // 0 — неділя
const DAYS_AHEAD = 30;      // на скільки днів наперед можна записатися
const MIN_NOTICE = 120;     // не пізніше ніж за стільки хвилин до сеансу
const DURATIONS = [30, 60, 90];
const STEP = 30;            // крок часу, хв
const KEEP_DAYS = 90;       // через стільки днів після візиту запис видаляється
const MAX_ACTIVE = 3;       // стільки майбутніх записів може мати один номер
const MAX_PER_HOUR = 5;     // заявок на годину з однієї IP-адреси
const SITE = 'https://tm-massage.com.ua/';
const TZ = 'Europe/Kyiv';

const hits = new Map();
let ready = false;

// ---------------------------------------------------------------- дрібниці
const WD = ['неділя', 'понеділок', 'вівторок', 'середа', 'четвер', 'п’ятниця', 'субота'];
const WDS = ['Нд', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
const MON = ['січня', 'лютого', 'березня', 'квітня', 'травня', 'червня', 'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня'];
const ACTIVE = "('pending','confirmed','offered')";

const hm = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const wday = (d) => new Date(d + 'T12:00:00Z').getUTCDay();
const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const nice = (d) => `${WD[wday(d)]}, ${+d.slice(8)} ${MON[+d.slice(5, 7) - 1]}`;
const short = (d) => `${WDS[wday(d)]} ${d.slice(8)}.${d.slice(5, 7)}`;
const pack = (d) => d.replace(/-/g, '');
const unpack = (s) => (/^\d{8}$/.test(s || '') ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : '');
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clean = (v, max) => (typeof v === 'string' ? v : '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);

function kyivNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { d: `${p.year}-${p.month}-${p.day}`, m: +p.hour * 60 + +p.minute };
}
function dayCells(d) {
  const h = HOURS[wday(d)], out = [];
  if (h) for (let t = h[0] * 60; t < h[1] * 60; t += STEP) out.push(t);
  return out;
}
const span = (t, dur) => Array.from({ length: dur / STEP }, (_, i) => t + i * STEP);
const fits = (free, t, dur) => span(t, dur).every((x) => free.includes(x));
const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
async function hookSecret(env) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('tm-hook:' + env.TELEGRAM_BOT_TOKEN));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------- база
async function init(db) {
  if (ready) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS bookings (id TEXT PRIMARY KEY, status TEXT NOT NULL, day TEXT NOT NULL, t INTEGER NOT NULL, dur INTEGER NOT NULL,
      name TEXT, phone TEXT, service TEXT, note TEXT, lang TEXT, src TEXT, by_client INTEGER DEFAULT 0, msg INTEGER, created TEXT)`),
    db.prepare('CREATE TABLE IF NOT EXISTS cells (day TEXT NOT NULL, t INTEGER NOT NULL, bid TEXT NOT NULL, PRIMARY KEY (day, t))'),
    db.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)'),
    db.prepare('CREATE INDEX IF NOT EXISTS i_day ON bookings (day)'),
  ]);
  ready = true;
}
const getB = (db, id) => db.prepare('SELECT * FROM bookings WHERE id = ?').bind(id).first();
const all = async (st) => (await st.all()).results;
const isConflict = (e) => /UNIQUE|constraint/i.test(String((e && e.message) || e) + String((e && e.cause) || ''));

// одна клітинка = 30 хв; PRIMARY KEY не дає зайняти її двічі, навіть якщо два клієнти натиснули одночасно
const holdCells = (db, id, day, t, dur) => span(t, dur).map((x) => db.prepare('INSERT INTO cells (day, t, bid) VALUES (?, ?, ?)').bind(day, x, id));
const freeCells = (db, id) => db.prepare('DELETE FROM cells WHERE bid = ?').bind(id);

async function takenMap(db, from, to) {
  const m = {};
  for (const r of await all(db.prepare('SELECT day, t, bid FROM cells WHERE day >= ? AND day <= ?').bind(from, to))) (m[r.day] = m[r.day] || {})[r.t] = r.bid;
  return m;
}
async function cleanup(db) {
  const old = addDays(kyivNow().d, -KEEP_DAYS);
  await db.batch([db.prepare('DELETE FROM bookings WHERE day < ?').bind(old), db.prepare('DELETE FROM cells WHERE day < ?').bind(old)]);
}
/** Переносить запис на інший час в одній операції: або все, або нічого. */
async function move(db, b, day, t, status) {
  try {
    await db.batch([freeCells(db, b.id), ...holdCells(db, b.id, day, t, b.dur),
      db.prepare('UPDATE bookings SET day = ?, t = ?, status = ? WHERE id = ?').bind(day, t, status, b.id)]);
    return true;
  } catch (e) { if (isConflict(e)) return false; throw e; }
}
/** Змінює статус лише з дозволених — захист від подвійного натискання. */
async function setStatus(db, id, from, to, byClient = 0) {
  const r = await db.prepare(`UPDATE bookings SET status = ?, by_client = ? WHERE id = ? AND status IN (${from.map((s) => `'${s}'`).join(',')})`).bind(to, byClient, id).run();
  if (!r.meta.changes) return false;
  if (to === 'cancelled') await freeCells(db, id).run();
  return true;
}

// ---------------------------------------------------------------- Telegram
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return r.json().catch(() => ({ ok: false }));
}
const send = (env, text, kb, extra = {}) => tg(env, 'sendMessage', {
  chat_id: env.TELEGRAM_CHAT_ID, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
  ...(kb ? { reply_markup: { inline_keyboard: kb } } : {}), ...extra,
});
const btn = (text, data) => ({ text, callback_data: data });
const rows = (list, n) => list.reduce((a, x, i) => (i % n ? a[a.length - 1].push(x) : a.push([x]), a), []);
const HEAD = { pending: '🆕 <b>Нова заявка</b>', confirmed: '✅ <b>Підтверджено</b>', offered: '🔁 <b>Запропоновано інший час</b>\nчекаємо на відповідь клієнта', cancelled: '❌ <b>Скасовано</b>' };

function card(b) {
  const l = [HEAD[b.status] + (b.status === 'cancelled' && b.by_client ? ' клієнтом' : ''), '',
    `📅 <b>${nice(b.day)}</b>`, `🕐 <b>${hm(b.t)}–${hm(b.t + b.dur)}</b> (${b.dur} хв)`];
  if (b.service) l.push(`💆 ${esc(b.service)}`);
  l.push(`👤 ${esc(b.name)}`);
  if (b.phone) l.push(`📞 ${esc(b.phone)}`);
  if (b.note) l.push(`💬 ${esc(b.note)}`);
  if (b.lang === 'en') l.push('🇬🇧 Клієнт користується англійською версією');
  return l.join('\n');
}
function cardKb(b) {
  if (b.status === 'pending') return [[btn('✅ Підтвердити', `c:${b.id}`)], [btn('🔁 Інший час', `o:${b.id}`), btn('❌ Скасувати', `x:${b.id}`)]];
  if (b.status === 'offered') return [[btn('✅ Клієнт погодився (телефоном)', `c:${b.id}`)], [btn('🔁 Інший час', `o:${b.id}`), btn('❌ Скасувати', `x:${b.id}`)]];
  if (b.status === 'confirmed') return [[btn('🔁 Перенести', `o:${b.id}`), btn('❌ Скасувати', `x:${b.id}`)]];
  return [];
}
const MENU = [[btn('📅 Сьогодні', 'd:0'), btn('📅 Завтра', 'd:1')], [btn('🗓 Найближчі 7 днів', 'w')], [btn('➕ Записати клієнта', 'a')], [btn('🚫 Закрити / відкрити час', 'k')]];

const edit = (env, q, text, kb) => tg(env, 'editMessageText', {
  chat_id: q.message.chat.id, message_id: q.message.message_id, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: kb || [] },
});
/** Оновлює першу картку заявки в чаті, коли щось змінив клієнт. */
const refreshCard = (env, b) => (b.msg ? tg(env, 'editMessageText', {
  chat_id: env.TELEGRAM_CHAT_ID, message_id: b.msg, text: card(b), parse_mode: 'HTML', reply_markup: { inline_keyboard: cardKb(b) },
}) : null);

async function dayText(db, d, title) {
  const list = await all(db.prepare(`SELECT * FROM bookings WHERE day = ? AND status IN ${ACTIVE} ORDER BY t`).bind(d));
  const ic = { pending: '⏳', confirmed: '✅', offered: '🔁' };
  const text = `📅 <b>${title ? title + ' — ' : ''}${nice(d)}</b>\n\n` + (list.length
    ? list.map((b) => `${ic[b.status]} <b>${hm(b.t)}–${hm(b.t + b.dur)}</b> ${esc(b.name)}${b.service ? ` · ${esc(b.service)}` : ''}${b.phone ? `\n      ${esc(b.phone)}` : ''}`).join('\n')
      + '\n\n✅ підтверджено  ⏳ чекає на вас  🔁 чекає на клієнта'
    : 'Записів немає.');
  return { text, kb: [...rows(list.map((b) => btn(`${ic[b.status]} ${hm(b.t)} ${b.name}`.slice(0, 40), `s:${b.id}`)), 2), [btn('☰ Меню', 'm')]] };
}

/** Кнопки з днями: skip — чи пропускати дні, де немає місця під dur хвилин. own — запис, чиї клітинки вважаємо вільними. */
async function dayButtons(db, prefix, dur, own) {
  const now = kyivNow(), busy = await takenMap(db, now.d, addDays(now.d, DAYS_AHEAD)), out = [];
  for (let i = 0; i <= DAYS_AHEAD && out.length < 21; i++) {
    const d = addDays(now.d, i), n = starts(busy[d], d, dur, own, now).length;
    if (n) out.push(btn(short(d), `${prefix}:${pack(d)}`));
  }
  return rows(out, 3);
}
function starts(busyDay, d, dur, own, now) {
  const free = dayCells(d).filter((t) => (!busyDay || !busyDay[t] || busyDay[t] === own) && (d > now.d || t > now.m));
  return free.filter((t) => fits(free, t, dur));
}
async function timeButtons(db, prefix, d, dur, own) {
  const busy = await takenMap(db, d, d);
  return rows(starts(busy[d], d, dur, own, kyivNow()).map((t) => btn(hm(t), `${prefix}:${pack(d)}:${t}`)), 4);
}
async function closeGrid(db, d) {
  const busy = (await takenMap(db, d, d))[d] || {}, cells = dayCells(d);
  const kb = rows(cells.map((t) => btn((busy[t] === 'block' ? '🚫 ' : busy[t] ? '👤 ' : '') + hm(t), `kt:${pack(d)}:${t}`)), 4);
  kb.push([btn('🚫 Закрити весь день', `kc:${pack(d)}`), btn('🟢 Відкрити весь день', `kf:${pack(d)}`)], [btn('← Інший день', 'k'), btn('☰ Меню', 'm')]);
  return { text: `🚫 <b>${nice(d)}</b>\n\nНатисніть час, щоб закрити або відкрити його для запису.\n🚫 закрито  👤 є запис`, kb };
}

async function onButton(env, q) {
  const db = env.DB, [cmd, a, b2, c3] = (q.data || '').split(':');
  let toast = '';
  const show = (r) => edit(env, q, r.text, r.kb);
  const now = kyivNow();
  const gone = async (id) => { const b = await getB(db, id); if (b) await edit(env, q, card(b), cardKb(b)); return 'Запис уже змінено'; };

  if (cmd === 'm') await edit(env, q, '☰ <b>Меню записів</b>', MENU);
  else if (cmd === 'd') { const n = +a || 0; await show(await dayText(db, addDays(now.d, n), n ? 'Завтра' : 'Сьогодні')); }
  else if (cmd === 'D') await show(await dayText(db, unpack(a)));
  else if (cmd === 'w') {
    const cnt = Object.fromEntries((await all(db.prepare(`SELECT day, COUNT(*) n FROM bookings WHERE day >= ? AND day <= ? AND status IN ${ACTIVE} GROUP BY day`).bind(now.d, addDays(now.d, 6)))).map((r) => [r.day, r.n]));
    const days = Array.from({ length: 7 }, (_, i) => addDays(now.d, i));
    await edit(env, q, '🗓 <b>Найближчі 7 днів</b>\n\n' + days.map((d) => `${short(d)} — ${cnt[d] ? `<b>${cnt[d]}</b> зап.` : 'вільно'}`).join('\n'), [...rows(days.map((d) => btn(short(d), `D:${pack(d)}`)), 4), [btn('☰ Меню', 'm')]]);
  } else if (['s', 'c', 'x', 'xx', 'o', 'od', 'ot', 'of', 'oc'].includes(cmd)) {
    const b = await getB(db, a);
    if (!b) toast = 'Запис не знайдено';
    else if (cmd === 's') await edit(env, q, card(b), cardKb(b));
    else if (b.status === 'cancelled') toast = await gone(a);
    else if (cmd === 'c') {
      if (await setStatus(db, a, ['pending', 'offered'], 'confirmed')) { b.status = 'confirmed'; await edit(env, q, card(b), cardKb(b)); toast = 'Підтверджено'; } else toast = await gone(a);
    } else if (cmd === 'x') await edit(env, q, card(b) + '\n\n<b>Точно скасувати цей запис?</b>', [[btn('❌ Так, скасувати', `xx:${a}`), btn('← Ні', `s:${a}`)]]);
    else if (cmd === 'xx') {
      if (await setStatus(db, a, ['pending', 'offered', 'confirmed'], 'cancelled')) { b.status = 'cancelled'; await edit(env, q, card(b), []); toast = 'Скасовано, час знову вільний'; } else toast = await gone(a);
    } else if (cmd === 'o') await edit(env, q, card(b) + '\n\n<b>Оберіть новий день:</b>', [...await dayButtons(db, `od:${a}`, b.dur, a), [btn('← Назад', `s:${a}`)]]);
    else if (cmd === 'od') { const d = unpack(b2); await edit(env, q, card(b) + `\n\n<b>Новий день: ${nice(d)}. Оберіть час:</b>`, [...await timeButtons(db, `ot:${a}`, d, b.dur, a), [btn('← Інший день', `o:${a}`)]]); }
    else if (cmd === 'ot') {
      const d = unpack(b2), t = +c3;
      await edit(env, q, card(b) + `\n\n<b>Новий час: ${nice(d)}, ${hm(t)}</b>\nЩо зробити?`, [[btn('📨 Запропонувати клієнту', `of:${a}:${b2}:${t}`)], [btn('✅ Уже домовились телефоном', `oc:${a}:${b2}:${t}`)], [btn('← Інший час', `od:${a}:${b2}`)]]);
    } else {
      const d = unpack(b2), t = +c3, st = cmd === 'oc' ? 'confirmed' : 'offered';
      const busy = await takenMap(db, d, d);
      if (starts(busy[d], d, b.dur, a, now).includes(t) && await move(db, b, d, t, st)) {
        Object.assign(b, { day: d, t, status: st });
        await edit(env, q, card(b), cardKb(b));
        toast = st === 'offered' ? (b.src === 'site' ? 'Клієнт побачить пропозицію на своїй сторінці запису' : 'Цей клієнт записаний вручну — зателефонуйте йому') : 'Перенесено';
      } else toast = 'Цей час уже зайнятий, оберіть інший';
    }
  } else if (cmd === 'a') {
    if (!a) await edit(env, q, '➕ <b>Записати клієнта</b>\n\nСкільки триватиме сеанс?', [DURATIONS.map((n) => btn(`${n} хв`, `a:${n}`)), [btn('☰ Меню', 'm')]]);
    else if (!b2) await edit(env, q, `➕ <b>Записати клієнта</b> · ${+a} хв\n\nОберіть день:`, [...await dayButtons(db, `a:${+a}`, +a), [btn('← Назад', 'a')]]);
    else if (!c3) await edit(env, q, `➕ <b>${nice(unpack(b2))}</b> · ${+a} хв\n\nОберіть час:`, [...await timeButtons(db, `a:${+a}`, unpack(b2), +a), [btn('← Інший день', `a:${+a}`)]]);
    else {
      const d = unpack(b2), r = await send(env, `➕ <b>${nice(d)}, ${hm(+c3)}</b> · ${+a} хв\n\nНапишіть у відповідь ім’я, телефон і масаж одним повідомленням.\nНаприклад: <i>Олена 0991234567 класичний</i>`, null, { reply_markup: { force_reply: true, input_field_placeholder: 'Ім’я, телефон, масаж' } });
      if (r.ok) await db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').bind('add', JSON.stringify({ dur: +a, d, t: +c3, msg: r.result.message_id })).run();
    }
  } else if (cmd === 'k') {
    const days = Array.from({ length: 21 }, (_, i) => addDays(now.d, i));
    await edit(env, q, '🚫 <b>Закрити або відкрити час</b>\n\nОберіть день:', [...rows(days.map((d) => btn(short(d), `kd:${pack(d)}`)), 3), [btn('☰ Меню', 'm')]]);
  } else if (['kd', 'kt', 'kc', 'kf'].includes(cmd)) {
    const d = unpack(a);
    if (cmd === 'kt' && dayCells(d).includes(+b2)) {
      const cur = await db.prepare('SELECT bid FROM cells WHERE day = ? AND t = ?').bind(d, +b2).first();
      if (cur && cur.bid !== 'block') toast = 'На цей час є запис';
      else if (cur) await db.prepare("DELETE FROM cells WHERE day = ? AND t = ? AND bid = 'block'").bind(d, +b2).run();
      else await db.prepare("INSERT OR IGNORE INTO cells (day, t, bid) VALUES (?, ?, 'block')").bind(d, +b2).run();
    }
    if (cmd === 'kc') {
      await db.batch(dayCells(d).map((t) => db.prepare("INSERT OR IGNORE INTO cells (day, t, bid) VALUES (?, ?, 'block')").bind(d, t)));
      const n = await db.prepare(`SELECT COUNT(*) n FROM bookings WHERE day = ? AND status IN ${ACTIVE}`).bind(d).first();
      toast = n.n ? `День закрито для нових. Уже є записів: ${n.n}` : 'День закрито';
    }
    if (cmd === 'kf') { await db.prepare("DELETE FROM cells WHERE day = ? AND bid = 'block'").bind(d).run(); toast = 'День відкрито'; }
    await show(await closeGrid(db, d));
  }
  await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, ...(toast ? { text: toast } : {}) });
}

async function onText(env, m) {
  const db = env.DB, text = (m.text || '').trim();
  const cmd = (text.match(/^\/(\w+)/) || [])[1];
  if (cmd) {
    if (cmd === 'today' || cmd === 'tomorrow') { const n = cmd === 'today' ? 0 : 1, r = await dayText(db, addDays(kyivNow().d, n), n ? 'Завтра' : 'Сьогодні'); await send(env, r.text, r.kb); }
    else if (cmd === 'menu' || cmd === 'start') await send(env, '☰ <b>Меню записів</b>', MENU);
    return;
  }
  const kv = await db.prepare("SELECT v FROM kv WHERE k = 'add'").first();
  if (!kv || !text || !m.reply_to_message) return;
  const w = JSON.parse(kv.v);
  if (m.reply_to_message.message_id !== w.msg) return;
  const ph = text.match(/(?:\+?38)?[\s(-]*0[\s()-]*(?:\d[\s()-]*){9}/);
  const digits = ph ? ph[0].replace(/\D/g, '').slice(-9) : '';
  const rest = (ph ? text.replace(ph[0], '|') : text).split('|').map((s) => s.replace(/^[\s,;·-]+|[\s,;·-]+$/g, ''));
  const b = { id: newId(), status: 'confirmed', day: w.d, t: w.t, dur: w.dur, name: (rest[0] || rest[1] || 'Клієнт').slice(0, 100), phone: digits ? '+380' + digits : '', service: rest[0] ? (rest[1] || '').slice(0, 80) : '', note: '', lang: 'uk', src: 'phone' };
  if (!(await insert(db, b))) { await send(env, 'На жаль, цей час щойно зайняли. Оберіть інший.', [[btn('➕ Обрати інший час', `a:${w.dur}`)]]); return; }
  await db.prepare("DELETE FROM kv WHERE k = 'add'").run();
  const r = await send(env, card(b), cardKb(b));
  if (r.ok) await db.prepare('UPDATE bookings SET msg = ? WHERE id = ?').bind(r.result.message_id, b.id).run();
}

async function insert(db, b) {
  try {
    await db.batch([...holdCells(db, b.id, b.day, b.t, b.dur),
      db.prepare('INSERT INTO bookings (id, status, day, t, dur, name, phone, service, note, lang, src, created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .bind(b.id, b.status, b.day, b.t, b.dur, b.name, b.phone, b.service, b.note, b.lang, b.src, new Date().toISOString())]);
    return true;
  } catch (e) { if (isConflict(e)) return false; throw e; }
}

// ---------------------------------------------------------------- сайт
async function apiSlots(env) {
  const now = kyivNow(), to = addDays(now.d, DAYS_AHEAD), busy = await takenMap(env.DB, now.d, to), days = [];
  let from = now.d, min = now.m + MIN_NOTICE;
  while (min >= 1440) { from = addDays(from, 1); min -= 1440; }
  for (let d = now.d; d <= to; d = addDays(d, 1)) days.push({ d, free: d < from ? [] : dayCells(d).filter((t) => !(busy[d] && busy[d][t]) && (d > from || t >= min)) });
  return { days };
}
const publicView = (b) => ({ status: b.status, day: b.day, t: b.t, dur: b.dur, service: b.service, byClient: !!b.by_client });

async function apiBook(env, x) {
  const db = env.DB, dur = +x.dur, t = +x.t, day = clean(x.day, 10);
  const b = { id: newId(), status: 'pending', day, t, dur, name: clean(x.name, 100), phone: clean(x.phone, 20).replace(/ /g, ''), service: clean(x.service, 80), note: clean(x.message, 1000), lang: x.lang === 'en' ? 'en' : 'uk', src: 'site' };
  if (b.name.length < 2 || !/^\+380\d{9}$/.test(b.phone) || !DURATIONS.includes(dur) || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isInteger(t)) return [422, {}];
  const slot = (await apiSlots(env)).days.find((y) => y.d === day);
  if (!slot || !fits(slot.free, t, dur)) return [409, { error: 'taken' }];
  const act = await db.prepare(`SELECT COUNT(*) n FROM bookings WHERE phone = ? AND day >= ? AND status IN ${ACTIVE}`).bind(b.phone, kyivNow().d).first();
  if (act.n >= MAX_ACTIVE) return [429, {}];
  if (!(await insert(db, b))) return [409, { error: 'taken' }];
  const r = await send(env, card(b), cardKb(b)).catch(() => ({ ok: false }));
  if (!r.ok) { // майстер не дізнається про заявку — не тримаємо час і чесно кажемо клієнтові зателефонувати
    await db.batch([freeCells(db, b.id), db.prepare('DELETE FROM bookings WHERE id = ?').bind(b.id)]);
    return [502, {}];
  }
  await db.prepare('UPDATE bookings SET msg = ? WHERE id = ?').bind(r.result.message_id, b.id).run();
  await cleanup(db);
  return [200, { ok: true, id: b.id, booking: publicView(b) }];
}

async function apiAction(env, id, action) {
  const db = env.DB, b = await getB(db, id);
  if (!b) return [404, {}];
  const now = kyivNow(), past = b.day < now.d || (b.day === now.d && b.t <= now.m);
  const rule = { accept: [['offered'], 'confirmed', '✅ Клієнт погодився на новий час'], decline: [['offered'], 'cancelled', '❌ Клієнту не підійшов новий час'], cancel: [['pending', 'confirmed', 'offered'], 'cancelled', '❌ Клієнт скасував запис'] }[action];
  if (!rule || past) return [409, { booking: publicView(b) }];
  if (!(await setStatus(db, id, rule[0], rule[1], 1))) return [409, { booking: publicView(await getB(db, id)) }];
  Object.assign(b, { status: rule[1], by_client: 1 });
  await send(env, `${rule[2]}\n\n<b>${nice(b.day)}, ${hm(b.t)}–${hm(b.t + b.dur)}</b>\n${esc(b.name)} · ${esc(b.phone)}`, [[btn('Відкрити запис', `s:${id}`)]]);
  await refreshCard(env, b);
  return [200, { ok: true, booking: publicView(b) }];
}

/** Старий спосіб: заявка без часу («передзвоніть мені»). */
async function legacyLead(env, x) {
  const name = clean(x.name, 100), phone = clean(x.phone, 20), service = clean(x.service, 80), time = clean(x.time, 40), message = clean(x.message, 1000), pg = clean(x.page, 120);
  if (name.length < 2 || !/^\+380 \d{2} \d{3} \d{2} \d{2}$/.test(phone)) return [422, {}];
  const l = ['📩 <b>Заявка без часу — передзвоніть клієнту</b>', '', `👤 ${esc(name)}`, `📞 ${esc(phone.replace(/ /g, ''))}`];
  if (service) l.push(`💆 ${esc(service)}`);
  if (time) l.push(`🕐 Коли зручно: ${esc(time)}`);
  if (message) l.push(`💬 ${esc(message)}`);
  if (pg) l.push('', `🔗 ${esc(pg)}`);
  const r = await send(env, l.join('\n'), env.DB ? [[btn('➕ Записати на час', 'a')]] : null);
  return r.ok ? [200, { ok: true }] : [502, {}];
}

/** /setup — підключає кнопки бота й показує, чи все налаштовано. Секретів не показує. */
async function setup(env, url) {
  const out = [], ok = (v, t, h) => out.push(`${v ? '✅' : '❌'} ${t}${v ? '' : ' — ' + h}`);
  const hasTok = !!env.TELEGRAM_BOT_TOKEN;
  ok(hasTok, 'Токен бота', 'додайте секрет TELEGRAM_BOT_TOKEN');
  ok(!!env.TELEGRAM_CHAT_ID, 'Чат для заявок', 'додайте секрет TELEGRAM_CHAT_ID');
  let dbOk = false;
  try { if (env.DB) { ready = false; await init(env.DB); dbOk = true; } } catch { /* покажемо нижче */ }
  ok(dbOk, 'База записів', 'додайте Binding → D1 database з назвою DB');
  if (hasTok) {
    const me = await tg(env, 'getMe', {});
    ok(me.ok, 'Telegram-бот відповідає', 'токен неправильний, створіть новий у @BotFather');
    if (me.ok && dbOk) {
      const h = await tg(env, 'setWebhook', { url: `${url.origin}/tg`, secret_token: await hookSecret(env), allowed_updates: ['message', 'callback_query'] });
      ok(h.ok, 'Кнопки бота підключено', 'оновіть цю сторінку ще раз');
      await tg(env, 'setMyCommands', { commands: [{ command: 'menu', description: 'Меню записів' }, { command: 'today', description: 'Записи на сьогодні' }, { command: 'tomorrow', description: 'Записи на завтра' }] });
      const seen = await env.DB.prepare("SELECT v FROM kv WHERE k = 'hello'").first();
      if (h.ok && env.TELEGRAM_CHAT_ID && !seen) {
        const s = await send(env, '🎉 <b>Онлайн-запис підключено</b>\n\nТут з’являтимуться заявки з кнопками. Меню відкривається командою /menu', MENU);
        ok(s.ok, 'Тестове повідомлення в чат', 'перевірте TELEGRAM_CHAT_ID і напишіть боту /start');
        if (s.ok) await env.DB.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('hello', '1')").run();
      }
    }
  }
  return new Response(`TM MASSAGE — онлайн-запис\n\n${out.join('\n')}\n`, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url), path = url.pathname.replace(/\/+$/, '') || '/';
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || 'https://tm-massage.com.ua,https://www.tm-massage.com.ua').split(',').map((s) => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    const cors = { 'Access-Control-Allow-Origin': originOk ? origin : allowed[0], 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
    const json = (status, body = {}) => new Response(JSON.stringify({ ok: false, ...body }), { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (path === '/setup' && request.method === 'GET') return setup(env, url);
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return json(500);
    if (env.DB) await init(env.DB);

    // натискання кнопок у Telegram: приймаємо лише від Telegram і лише з нашого чату
    if (path === '/tg' && request.method === 'POST') {
      if (!env.DB || request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== await hookSecret(env)) return json(403);
      const u = await request.json().catch(() => ({}));
      const chat = u.callback_query ? u.callback_query.message && u.callback_query.message.chat : u.message && u.message.chat;
      if (chat && String(chat.id) === String(env.TELEGRAM_CHAT_ID).trim()) {
        try { if (u.callback_query) await onButton(env, u.callback_query); else await onText(env, u.message); } catch (e) {
          console.error(e);
          if (u.callback_query) await tg(env, 'answerCallbackQuery', { callback_query_id: u.callback_query.id, text: 'Помилка, спробуйте ще раз' });
        }
      }
      return new Response('ok');
    }

    if (!originOk) return json(403);
    const m = path.match(/^\/b\/([a-z0-9]{16})$/);
    if (request.method === 'GET') {
      if (!env.DB) return json(503);
      if (path === '/slots') return json(200, { ok: true, ...(await apiSlots(env)) });
      if (m) { const b = await getB(env.DB, m[1]); return b ? json(200, { ok: true, booking: publicView(b) }) : json(404); }
      return json(404);
    }
    if (request.method !== 'POST') return json(405);

    const raw = await request.text();
    if (raw.length > 4096) return json(413);
    let x; try { x = JSON.parse(raw); } catch { return json(400); }
    if (!x || typeof x !== 'object') return json(400);
    if (m) { if (!env.DB) return json(503); return json(...await apiAction(env, m[1], x.action)); }
    if (path !== '/' && path !== '/book') return json(404);
    if (x.website) return json(200, { ok: true }); // приховане поле заповнюють лише боти

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown', ts = Date.now();
    const recent = (hits.get(ip) || []).filter((h) => h > ts - 3600e3);
    if (recent.length >= MAX_PER_HOUR) return json(429);
    const res = path === '/book' ? (env.DB ? await apiBook(env, x) : [503, {}]) : await legacyLead(env, x);
    if (res[0] === 200) { recent.push(ts); hits.set(ip, recent); }
    return json(...res);
  },

  // необовʼязково: Trigger Events → Cron 0 17 * * * — щовечора надсилає записи на завтра
  async scheduled(event, env) {
    if (!env.DB) return;
    await init(env.DB); await cleanup(env.DB);
    const r = await dayText(env.DB, addDays(kyivNow().d, 1), 'Завтра');
    await send(env, r.text, r.kb);
  },
};
