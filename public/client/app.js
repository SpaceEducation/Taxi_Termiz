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
let markers = [];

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
  const find = document.querySelector('#findDriversBtn');
  if (!route) {
    from.disabled = true;
    to.disabled = true;
    find.disabled = true;
    from.innerHTML = '<option value="">Avval yo‘nalishni tanlang</option>';
    to.innerHTML = '<option value="">Avval yo‘nalishni tanlang</option>';
    return;
  }
  const options = route.orderedStops.map((stop) => `<option value="${stop.order}">${stop.name}</option>`).join('');
  from.innerHTML = '<option value="">Qayerdan ketasiz?</option>' + options;
  to.innerHTML = '<option value="">Qayerga borasiz?</option>';
  from.disabled = false;
  to.disabled = true;
  find.disabled = true;
  route.orderedStops.forEach((stop) => L.marker([stop.latitude, stop.longitude]).addTo(map).bindPopup(stop.name));
}

function onFromChange() {
  const route = routes.find((item) => item._id === document.querySelector('#routeSelect').value);
  const fromIndex = Number(document.querySelector('#fromSelect').value);
  const to = document.querySelector('#toSelect');
  if (!route || document.querySelector('#fromSelect').value === '') {
    to.disabled = true;
    to.innerHTML = '<option value="">Avval yo‘nalishni tanlang</option>';
    document.querySelector('#findDriversBtn').disabled = true;
    return;
  }
  const forward = route.orderedStops.filter((stop) => stop.order > fromIndex);
  const reverse = route.orderedStops.filter((stop) => stop.order < fromIndex).reverse();
  const options = [...forward, ...reverse].map((stop) => `<option value="${stop.order}">${stop.name}</option>`).join('');
  to.innerHTML = '<option value="">Qayerga borasiz?</option>' + options;
  to.disabled = false;
  document.querySelector('#findDriversBtn').disabled = true;
}

async function findDrivers() {
  const routeId = document.querySelector('#routeSelect').value;
  const fromStop = Number(document.querySelector('#fromSelect').value);
  const toStop = Number(document.querySelector('#toSelect').value);
  if (!routeId || document.querySelector('#fromSelect').value === '' || document.querySelector('#toSelect').value === '' || fromStop === toStop) return toast('Yo‘nalishni to‘liq tanlang');
  try {
    const data = await apiRequest(`/api/drivers/nearby?routeId=${encodeURIComponent(routeId)}&fromStop=${fromStop}&toStop=${toStop}`, { role: 'passenger' });
    for (const marker of markers) map.removeLayer(marker);
    markers = [];
    const list = document.querySelector('#driversList');
    if (!data.drivers.length) {
      list.innerHTML = '<p class="status">Mos haydovchi topilmadi</p>';
      return;
    }
    list.innerHTML = data.drivers.map((driver) => `<div class="order-row"><div><strong>${driver.fullName || 'Haydovchi'}</strong><div class="status">${driver.carModel || ''} · ${driver.carNumber || ''}</div><div class="status">Bo‘sh: ${driver.availableSeats}</div></div><button class="primary order-button" data-driver-id="${driver.id}">Buyurtma</button></div>`).join('');
    for (const driver of data.drivers) {
      if (driver.currentLocation) {
        markers.push(L.marker([driver.currentLocation.latitude, driver.currentLocation.longitude]).addTo(map).bindPopup(driver.fullName || 'Haydovchi'));
      }
    }
    for (const button of list.querySelectorAll('.order-button')) {
      button.addEventListener('click', (event) => createOrder(event.currentTarget.dataset.driverId));
    }
  } catch (error) {
    toast(error.message);
  }
}

async function createOrder(driverId) {
  const routeId = document.querySelector('#routeSelect').value;
  const fromStop = Number(document.querySelector('#fromSelect').value);
  const toStop = Number(document.querySelector('#toSelect').value);
  const seats = Number(document.querySelector('#seatsInput').value);
  try {
    const data = await apiRequest('/api/orders', { method: 'POST', role: 'passenger', body: { routeId, fromStop, toStop, seats, driverId } });
    toast(`Buyurtma yaratildi: ${data.order.status}`);
    beginPassengerOrdersPolling();
  } catch (error) {
    toast(error.message);
  }
}

async function registerPassenger(event) {
  event.preventDefault();
  const body = Object.fromEntries(new FormData(event.currentTarget).entries());
  const errorEl = document.querySelector('#registrationError');
  const button = document.querySelector('#registerPassengerBtn');
  errorEl.hidden = true;
  button.disabled = true;
  button.textContent = 'Saqlanmoqda...';
  try {
    await apiRequest('/api/passenger/register', { method: 'POST', role: 'passenger', body });
    showMain();
    await loadRoutes();
    beginPassengerOrdersPolling();
    toast('Ro‘yxatdan o‘tish muvaffaqiyatli');
  } catch (error) {
    errorEl.textContent = error.message;
    errorEl.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = 'Ro‘yxatdan o‘tish';
  }
}

let passengerOrdersTimer = null;

async function loadPassengerOrders() {
  try {
    const data = await apiRequest('/api/orders/my', { role: 'passenger' });
    const list = document.querySelector('#passengerOrdersList');
    if (!data.orders?.length) {
      list.innerHTML = '<p class="status">Buyurtmalar yo‘q</p>';
      return;
    }
    list.innerHTML = data.orders.map((order) => {
      const statusText = { pending: 'Haydovchi izlanmoqda', accepted: 'Haydovchi qabul qildi', in_progress: 'Yo‘lga chiqildi', completed: 'Yakunlandi', cancelled: 'Bekor qilindi' }[order.status] || order.status;
      const driverName = order.driverId?.userId?.fullName || order.driverId?.carNumber || '';
      return `<div class="order-row"><div><strong>${statusText}</strong><div class="status">${driverName}</div></div><span class="badge">${order.seats} o‘rin</span></div>`;
    }).join('');
  } catch (error) { toast(error.message); }
}

function beginPassengerOrdersPolling() {
  if (passengerOrdersTimer) clearInterval(passengerOrdersTimer);
  loadPassengerOrders();
  passengerOrdersTimer = setInterval(loadPassengerOrders, 5000);
}

document.querySelector('#passengerRegistrationForm').addEventListener('submit', registerPassenger);
document.querySelector('#routeSelect').addEventListener('change', onRouteChange);
document.querySelector('#fromSelect').addEventListener('change', onFromChange);
document.querySelector('#toSelect').addEventListener('change', () => {
  document.querySelector('#findDriversBtn').disabled = document.querySelector('#toSelect').value === '';
});
document.querySelector('#findDriversBtn').addEventListener('click', findDrivers);

(async () => {
  try {
    const auth = await apiRequest('/api/auth/telegram', { method: 'POST', role: 'passenger', body: { role: 'passenger' } });
    if (auth.registered) {
      showMain();
      await loadRoutes();
      beginPassengerOrdersPolling();
    } else {
      showRegistration();
      const parts = (auth.user?.fullName || '').split(/\s+/);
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
