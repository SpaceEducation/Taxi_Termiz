export async function apiRequest(path, { method = 'GET', body, role } = {}) {
  const tg = window.Telegram?.WebApp;
  const headers = { 'content-type': 'application/json' };
  if (tg?.initData) headers['x-telegram-init-data'] = tg.initData;
  if (role) headers['x-telegram-role'] = role;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  let response;
  try {
    response = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: controller.signal });
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Server javobi uchun vaqt tugadi. Internet yoki Mini App ulanishini tekshiring');
    throw new Error(`Serverga ulanishda xatolik: ${error.message}`);
  } finally {
    clearTimeout(timeout);
  }
  const data = await response.json().catch(() => ({ success: false, message: 'Server javobini o\'qib bo\'lmadi' }));
  if (!response.ok) throw new Error(data.message || 'So\'rov bajarilmadi');
  return data;
}
