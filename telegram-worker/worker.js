/**
 * TM MASSAGE — пересилання заявок із форм сайту в Telegram.
 *
 * Працює безкоштовно на Cloudflare Workers. Токен бота зберігається лише
 * в секретних змінних Cloudflare і ніколи не потрапляє в код сайту на GitHub.
 *
 * Змінні (Worker → Settings → Variables and Secrets):
 *   TELEGRAM_BOT_TOKEN — тип Secret: токен бота від @BotFather
 *   TELEGRAM_CHAT_ID   — тип Secret: куди надсилати заявки (ваш id або id групи)
 *   ALLOWED_ORIGINS    — тип Text: адреси сайту через кому,
 *                        наприклад https://tm-massage.com.ua,https://www.tm-massage.com.ua
 */

const MAX_PER_HOUR = 5; // не більше 5 заявок на годину з однієї IP-адреси
const hits = new Map(); // лічильник у пам'яті воркера (захист від випадкових повторів і простого спаму)

function json(status, ok, cors) {
  return new Response(JSON.stringify({ ok }), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function clean(value, max) {
  return (typeof value === 'string' ? value : '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, max);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || 'https://tm-massage.com.ua,https://www.tm-massage.com.ua')
      .split(',').map((s) => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': originOk ? origin : allowed[0],
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return json(405, false, cors);
    if (!originOk) return json(403, false, cors);
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return json(500, false, cors);

    const raw = await request.text();
    if (raw.length > 4096) return json(413, false, cors);
    let data;
    try { data = JSON.parse(raw); } catch { return json(400, false, cors); }
    if (!data || typeof data !== 'object') return json(400, false, cors);

    // Приховане поле: його заповнюють лише боти — вдаємо успіх і нічого не надсилаємо
    if (data.website) return json(200, true, cors);

    const name = clean(data.name, 100);
    const phone = clean(data.phone, 20);
    const service = clean(data.service, 80);
    const time = clean(data.time, 20);
    const message = clean(data.message, 1000);
    const page = clean(data.page, 120);
    if (name.length < 2 || !/^\+380 \d{2} \d{3} \d{2} \d{2}$/.test(phone)) return json(422, false, cors);

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const now = Date.now();
    const recent = (hits.get(ip) || []).filter((t) => t > now - 3600e3);
    if (recent.length >= MAX_PER_HOUR) return json(429, false, cors);
    recent.push(now);
    hits.set(ip, recent);

    const lines = ['📩 Нова заявка з сайту TM MASSAGE', '', `👤 Ім'я: ${name}`, `📞 Телефон: ${phone}`];
    if (service) lines.push(`💆 Послуга: ${service}`);
    if (time) lines.push(`🕐 Коли зручно: ${time}`);
    if (message) lines.push(`💬 Коментар: ${message}`);
    if (page) lines.push('', `🔗 Сторінка: ${page}`);

    const tg = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: lines.join('\n') }),
    });
    return json(tg.ok ? 200 : 502, tg.ok, cors);
  },
};
