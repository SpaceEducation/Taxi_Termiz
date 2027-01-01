import { apiRequest } from '/shared/api.js';
import { createTaxiMap } from '/shared/map.js';
import { TAXIBOT_CONFIG } from '/shared/config.js';

const tg=window.Telegram?.WebApp;tg?.ready();tg?.expand();
const map=createTaxiMap('map',TAXIBOT_CONFIG.mapCenter,TAXIBOT_CONFIG.mapZoom);
let markers=[];
const toast=(text)=>{const el=document.querySelector('#toast');el.textContent=text;el.classList.add('show');setTimeout(()=>el.classList.remove('show'),3000)};

async function auth(){await apiRequest('/api/auth/telegram',{method:'POST',role:'passenger',body:{role:'passenger'}})}
async function loadRoutes(){const data=await apiRequest('/api/routes');const select=document.querySelector('#routeSelect');select.innerHTML=data.routes.map(r=>`<option value="${r._id}">${r.name}</option>`).join('');if(data.routes[0])fillStops(data.routes[0]);}
function fillStops(route){const html=route.orderedStops.map(s=>`<option value="${s.order}">${s.name}</option>`).join('');const from=document.querySelector('#fromSelect'),to=document.querySelector('#toSelect');from.innerHTML=html;to.innerHTML=html;to.selectedIndex=route.orderedStops.length-1;for(const stop of route.orderedStops)L.marker([stop.latitude,stop.longitude]).addTo(map).bindPopup(stop.name);}

async function findDrivers(){const routeId=document.querySelector('#routeSelect').value;const fromStop=Number(document.querySelector('#fromSelect').value);const toStop=Number(document.querySelector('#toSelect').value);if(fromStop===toStop)return toast('Turli nuqtalarni tanlang');try{const data=await apiRequest(`/api/drivers/nearby?routeId=${encodeURIComponent(routeId)}&fromStop=${fromStop}&toStop=${toStop}`,{role:'passenger'});for(const marker of markers)map.removeLayer(marker);markers=[];const list=document.querySelector('#driversList');if(!data.drivers.length){list.innerHTML='<p class="status">Mos haydovchi topilmadi</p>';return;}list.innerHTML=data.drivers.map(d=>`<div class="order-row"><div><strong>${d.fullName||'Haydovchi'}</strong><div class="status">${d.carModel||''} · ${d.carNumber||''}</div><div class="status">Bo‘sh: ${d.availableSeats}</div></div><button class="primary" data-driver="${d.id}" style="width:130px">Buyurtma</button></div>`).join('');for(const d of data.drivers){if(d.currentLocation){markers.push(L.marker([d.currentLocation.latitude,d.currentLocation.longitude]).addTo(map).bindPopup(d.fullName||'Haydovchi'));}}for(const button of list.querySelectorAll('[data-driver]'))button.addEventListener('click',()=>createOrder(button.dataset.driver));}catch(error){toast(error.message)}}
async function createOrder(){const routeId=document.querySelector('#routeSelect').value;const fromStop=Number(document.querySelector('#fromSelect').value);const toStop=Number(document.querySelector('#toSelect').value);const seats=Number(document.querySelector('#seatsInput').value);try{const data=await apiRequest('/api/orders',{method:'POST',role:'passenger',body:{routeId,fromStop,toStop,seats}});toast(`Buyurtma yaratildi: ${data.order.status}`);}catch(error){toast(error.message)}}

document.querySelector('#findDriversBtn').addEventListener('click',findDrivers);document.querySelector('#routeSelect').addEventListener('change',async()=>{const data=await apiRequest('/api/routes');const route=data.routes.find(r=>r._id===document.querySelector('#routeSelect').value);if(route)fillStops(route)});
(async()=>{try{await auth();await loadRoutes();}catch(error){toast(error.message)}})();
