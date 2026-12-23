/*
 * Налаштування сайту TM MASSAGE — цей файл можна редагувати вручну прямо на GitHub.
 *
 * leadUrl — адреса Cloudflare Worker, який пересилає заявки з форм у Telegram.
 *   Як його створити — див. README.md, розділ «Заявки в Telegram».
 *   Приклад: "https://tm-massage-lead.vashe-imya.workers.dev"
 *   Поки адреса порожня, форма просить відвідувача зателефонувати.
 *
 * analyticsToken — токен Cloudflare Web Analytics (статистика без cookies).
 *   Як отримати — див. README.md, розділ «Статистика відвідувань».
 *   Приклад: "a1b2c3d4e5f6..."  Поки порожньо, статистика вимкнена.
 */
window.TM_CONFIG = {
  leadUrl: "https://tm-massage-lead.dimagosovskij9.workers.dev",
  analyticsToken: "24c824eeb2ba4783b23d3a9416a0fb40"
};
