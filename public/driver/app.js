import { apiRequest } from '/shared/api.js';
import { createTaxiMap } from '/shared/map.js';
import { TAXIBOT_CONFIG } from '/shared/config.js';

const tg = window.Telegram?.WebApp;
tg?.ready(); tg?.expand();

const loadingScreen = document.querySelector('#loadingScreen');
const registrationScreen = document.querySelector('#registrationScreen');
const mainScreen = document.querySelector('#mainScreen');
const toast = (text) => {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3000);
};

const map = createTaxiMap('map', TAXIBOT_CONFIG.mapCenter, TAXIBOT_CONFIG.mapZoom);
let routes = [];
let watchId = null;
let currentLocationMarker = null;
let ordersTimer = null;

function showMain() {
  loadingScreen.hidden = true;
  registrationScreen.hidden = true;
  mainScreen.hidden = false;
}

function showRegistration() {
  loadingScreen.hidden = true;
  mainScreen.hidden = true;
  registrationScreen.hidden = false;
}

async function loadRoutes() {
  const routeSelect = document.querySelector('#routeSelect');
  routeSelect.innerHTML = '<option value="">Yuklanmoqda...</option>';
  routeSelect.disabled = true;
  try {
    const data = await apiRequest('/api/routes');
    routes = Array.isArray(data.routes) ? data.routes : [];
    if (!routes.length) {
      routeSelect.innerHTML = '<option value="">Yo‘nalishlar topilmadi</option>';
      return;
    }
    routeSelect.innerHTML = '<option value="">Yo‘nalishni tanlang</option>' + routes.map((route) => `<option value="${route._id}">${route.name}</option>`).join('');
    routeSelect.disabled = false;
  } catch (error) {
    routeSelect.innerHTML = '<option value="">Xatolik yuz berdi</option>';
    toast(error.message);
  }
}

function onRouteChange() {
  const route = routes.find((item) => item._id === document.querySelector('#routeSelect').value);
  const from = document.querySelector('#fromSelect');
  const to = document.querySelector('#toSelect');
  const start = document.querySelector('#startRouteBtn');
  if (!route) {
    from.disabled = true;
    to.disabled = true;
    start.disabled = true;
    from.innerHTML = '<option value="">Avval yo‘nalishni tanlang</option>';
    to.innerHTML = '<option value="">Avval boshlang‘ichni tanlang</option>';
    return;
  }
  const options = route.orderedStops.map((stop) => `<option value="${stop.order}">${stop.name}</option>`).join('');
  from.innerHTML = '<option value="">Boshlang‘ichni tanlang</option>' + options;
  to.innerHTML = '<option value="">Oxirgi nuqtani tanlang</option>';
  from.disabled = false;
  to.disabled = true;
  start.disabled = true;
  route.orderedStops.forEach((stop) => L.marker([stop.latitude, stop.longitude]).addTo(map).bindPopup(stop.name));
}

function onFromChange() {
  const route = routes.find((item) => item._id === document.querySelector('#routeSelect').value);
  const fromIndex = Number(document.querySelector('#fromSelect').value);
  const to = document.querySelector('#toSelect');
  if (!route || document.querySelector('#fromSelect').value === '') {
    to.disabled = true;
    to.innerHTML = '<option value="">Avval boshlang‘ichni tanlang</option>';
    document.querySelector('#startRouteBtn').disabled = true;
    return;
  }
  const forward = route.orderedStops.filter((stop) => stop.order > fromIndex);
  const reverse = route.orderedStops.filter((stop) => stop.order < fromIndex).reverse();
  const options = [...forward, ...reverse].map((stop) => `<option value="${stop.order}">${stop.name}</option>`).join('');
  to.innerHTML = '<option value="">Oxirgi nuqtani tanlang</option>' + options;
  to.disabled = false;
  document.querySelector('#startRouteBtn').disabled = true;
}

async function restoreRoute() {
  try {
    const data = await apiRequest('/api/driver/active-route', { role: 'driver' });
    if (data.activeRoute) {
      document.querySelector('#statusBadge').textContent = 'Faol';
      startGps();
      beginOrdersPolling();
    }
  } catch (error) {
    toast(error.message);
  }
}

function startGps() {
  if (!navigator.geolocation) return toast('Brauzer GPSni qo‘llab-quvvatlamaydi');
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = navigator.geolocation.watchPosition(async (pos) => {
    if (pos.coords.accuracy > TAXIBOT_CONFIG.gpsMaximumAccuracy) return;
    try {
      await apiRequest('/api/location', { method: 'POST', role: 'driver', body: { latitude: pos.coords.latitude, longitude: pos.coords.longitude, accuracy: pos.coords.accuracy, timestamp: pos.timestamp } });
      const point = [pos.coords.latitude, pos.coords.longitude];
      map.setView(point, 14);
      if (currentLocationMarker) currentLocationMarker.setLatLng(point);
      else currentLocationMarker = L.circleMarker(point, { radius: 8, color: '#171717', fillColor: '#f5b700', fillOpacity: 1 }).addTo(map).bindPopup('Sizning joriy joylashuvingiz');
    } catch (error) { toast(error.message); }
  }, () => toast('GPS ruxsatini berin'), { enableHighAccuracy: true, maximumAge: TAXIBOT_CONFIG.gpsMaximumAgeMs, timeout: 15000 });
}

async function startRoute() {
  const routeId = document.querySelector('#routeSelect').value;
  const fromStopIndex = Number(document.querySelector('#fromSelect').value);
  const toStopIndex = Number(document.querySelector('#toSelect').value);
  const seats = Number(document.querySelector('#seatsInput').value);
  if (!routeId || fromStopIndex === toStopIndex || document.querySelector('#toSelect').value === '') return toast('Yo‘nalishni to‘liq tanlang');
  try {
    await apiRequest('/api/driver/start-route', { method: 'POST', role: 'driver', body: { routeId, fromStopIndex, toStopIndex, seats, pickupAlongRoute: document.querySelector('#pickupInput').checked } });
    document.querySelector('#statusBadge').textContent = 'Faol';
    startGps();
    beginOrdersPolling();
    toast('Yo‘nalish boshlandi');
  } catch (error) { toast(error.message); }
}

async function endRoute() {
  try {
    await apiRequest('/api/driver/end-route', { method: 'POST', role: 'driver' });
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    document.querySelector('#statusBadge').textContent = 'Offline';
    toast('Yo‘nalish yakunlandi');
    if (ordersTimer) clearInterval(ordersTimer);
    ordersTimer = null;
    if (currentLocationMarker) {
      map.removeLayer(currentLocationMarker);
      currentLocationMarker = null;
    }
  } catch (error) { toast(error.message); }
}

async function loadProfile() {
  try {
    const data = await apiRequest('/api/driver/me', { role: 'driver' });
    const driver = data.driver;
    document.querySelector('#profileCard').innerHTML = `<h3>${driver.userId?.fullName || 'Haydovchi profili'}</h3><p>${driver.carModel || ''} · ${driver.carNumber || ''}</p><p>${driver.availableSeats || 0}/${driver.totalSeats || 0} bo‘sh o‘rin</p><button id="endRouteBtn" class="secondary">Yo‘nalishni yakunlash</button>`;
    document.querySelector('#endRouteBtn')?.addEventListener('click', endRoute);
  } catch (error) { toast(error.message); }
}

async function registerDriver(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const body = Object.fromEntries(new FormData(form).entries());
  body.totalSeats = Number(body.totalSeats);
  const errorEl = document.querySelector('#registrationError');
  const button = document.querySelector('#registerDriverBtn');
  errorEl.hidden = true;
  button.disabled = true;
  button.textContent = 'Saqlanmoqda...';
  try {
    await apiRequest('/api/driver/register', { method: 'POST', role: 'driver', body });
    showMain();
    await Promise.all([loadRoutes(), restoreRoute(), loadProfile()]);
    toast('Ro‘yxatdan o‘tish muvaffaqiyatli');
  } catch (error) {
    errorEl.textContent = error.message;
    errorEl.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = 'Ro‘yxatdan o‘tish';
  }
}

async function loadOrders() {
  try {
    const data = await apiRequest('/api/orders/my', { role: 'driver' });
    const list = document.querySelector('#ordersList');
    if (!data.orders?.length) {
      list.innerHTML = '<p class="status">Mos buyurtmalar yo‘q</p>';
      return;
    }
    list.innerHTML = data.orders.map((order) => {
      const passengerName = order.passengerId?.fullName || 'Yo‘lovchi';
      return `<div class="order-row"><div><strong>${passengerName}</strong><div class="status">${order.seats} yo‘lovchi · ${order.status}</div></div><button class="primary order-accept" data-order-id="${order._id}" style="width:130px">Qabul qilish</button></div>`;
    }).join('');
    for (const button of list.querySelectorAll('.order-accept')) {
      button.addEventListener('click', async () => {
        try {
          await apiRequest(`/api/orders/${button.dataset.orderId}/accept`, { method: 'POST', role: 'driver' });
          toast('Buyurtma qabul qilindi');
          await loadOrders();
        } catch (error) { toast(error.message); }
      });
    }
  } catch (error) { toast(error.message); }
}

function beginOrdersPolling() {
  if (ordersTimer) clearInterval(ordersTimer);
  loadOrders();
  ordersTimer = setInterval(loadOrders, 5000);
}

for (const button of document.querySelectorAll('.bottom-nav button')) {
  button.addEventListener('click', () => {
    document.querySelectorAll('.bottom-nav button').forEach((item) => item.classList.remove('active'));
    button.classList.add('active');
    for (const id of ['home', 'route', 'orders', 'profile']) document.querySelector('#' + id).hidden = id !== button.dataset.page;
    if (button.dataset.page === 'profile') loadProfile();
  });
}

document.querySelector('#driverRegistrationForm').addEventListener('submit', registerDriver);
document.querySelector('#routeSelect').addEventListener('change', onRouteChange);
document.querySelector('#fromSelect').addEventListener('change', onFromChange);
document.querySelector('#toSelect').addEventListener('change', () => { document.querySelector('#startRouteBtn').disabled = document.querySelector('#toSelect').value === ''; });
document.querySelector('#startRouteBtn').addEventListener('click', startRoute);

(async () => {
  try {
    const auth = await apiRequest('/api/auth/telegram', { method: 'POST', role: 'driver', body: { role: 'driver' } });
    if (auth.registered) {
      showMain();
      await Promise.all([loadRoutes(), restoreRoute(), loadProfile()]);
    } else {
      showRegistration();
      const fullName = auth.user?.fullName || '';
      const parts = fullName.split(/\s+/);
      if (parts[0]) document.querySelector('#firstName').value = parts.shift();
      if (parts.length) document.querySelector('#lastName').value = parts.join(' ');
      if (auth.user?.phone) document.querySelector('#phone').value = auth.user.phone;
    }
  } catch (error) {
    registrationScreen.hidden = true;
    mainScreen.hidden = true;
    loadingScreen.hidden = false;
    loadingScreen.querySelector('.card').textContent = tg?.initData ? error.message : 'Bu sahifa faqat Telegram ichida ochilishi kerak';
  }
})();
