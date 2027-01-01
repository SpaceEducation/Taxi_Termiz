export async function apiRequest(path, { method = 'GET', body, role } = {}) {
  const tg = window.Telegram?.WebApp;
  const headers = { 'content-type': 'application/json' };
  if (tg?.initData) headers['x-telegram-init-data'] = tg.initData;
  if (role) headers['x-telegram-role'] = role;
  const response = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json().catch(() => ({ success: false, message: 'Server javobini o\'qib bo\'lmadi' }));
  if (!response.ok) throw new Error(data.message || 'So\'rov bajarilmadi');
  return data;
}
