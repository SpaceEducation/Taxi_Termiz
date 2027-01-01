import { apiRequest } from '/shared/api.js';
import { createTaxiMap } from '/shared/map.js';
import { TAXIBOT_CONFIG } from '/shared/config.js';

const tg = window.Telegram?.WebApp;
tg?.ready(); tg?.expand();
const map = createTaxiMap('map', TAXIBOT_CONFIG.mapCenter, TAXIBOT_CONFIG.mapZoom);
let watchId = null;
let currentRoute = null;

const toast = (text) => { const el=document.querySelector('#toast'); el.textContent=text; el.classList.add('show'); setTimeout(()=>el.classList.remove('show'),3000); };

async function auth(){ await apiRequest('/api/auth/telegram',{method:'POST',role:'driver',body:{role:'driver'}}); }
async function loadRoutes(){ const data=await apiRequest('/api/routes'); const routeSelect=document.querySelector('#routeSelect'); routeSelect.innerHTML=data.routes.map(r=>`<option value="${r._id}">${r.name}</option>`).join(''); if(data.routes[0]) fillStops(data.routes[0]); }
function fillStops(route){ const from=document.querySelector('#fromSelect'),to=document.querySelector('#toSelect'); const html=route.orderedStops.map(s=>`<option value="${s.order}">${s.name}</option>`).join(''); from.innerHTML=html;to.innerHTML=html;to.selectedIndex=route.orderedStops.length-1; }

async function restoreRoute(){ try{ const data=await apiRequest('/api/driver/active-route',{role:'driver'}); if(data.activeRoute){ currentRoute=data.activeRoute; document.querySelector('#statusBadge').textContent='Faol'; startGps(); } }catch(error){ toast(error.message); } }

function startGps(){ if(!navigator.geolocation){toast('Brauzer GPSni qo‘llab-quvvatlamaydi');return;} watchId=navigator.geolocation.watchPosition(async pos=>{ if(pos.coords.accuracy>TAXIBOT_CONFIG.gpsMaximumAccuracy){return;} try{ await apiRequest('/api/location',{method:'POST',role:'driver',body:{latitude:pos.coords.latitude,longitude:pos.coords.longitude,accuracy:pos.coords.accuracy,timestamp:pos.timestamp}}); map.setView([pos.coords.latitude,pos.coords.longitude],14); }catch(error){toast(error.message);} },()=>toast('GPS ruxsatini bering'),{enableHighAccuracy:true,maximumAge:TAXIBOT_CONFIG.gpsMaximumAgeMs,timeout:15000}); }

async function startRoute(){ const routeId=document.querySelector('#routeSelect').value; const fromStopIndex=Number(document.querySelector('#fromSelect').value);const toStopIndex=Number(document.querySelector('#toSelect').value);const seats=Number(document.querySelector('#seatsInput').value);if(fromStopIndex===toStopIndex)return toast('Turli nuqtalarni tanlang');try{await apiRequest('/api/driver/start-route',{method:'POST',role:'driver',body:{routeId,fromStopIndex,toStopIndex,seats,pickupAlongRoute:document.querySelector('#pickupInput').checked}});document.querySelector('#statusBadge').textContent='Faol';startGps();toast('Yo‘nalish boshlandi');}catch(error){toast(error.message);} }
async function endRoute(){ try{await apiRequest('/api/driver/end-route',{method:'POST',role:'driver'});if(watchId!==null)navigator.geolocation.clearWatch(watchId);watchId=null;document.querySelector('#statusBadge').textContent='Offline';toast('Yo‘nalish yakunlandi');}catch(error){toast(error.message);} }

async function loadProfile(){ try{const data=await apiRequest('/api/driver/me',{role:'driver'});const d=data.driver;document.querySelector('#profileCard').innerHTML=`<h3>${d.userId?.fullName||'Haydovchi profili'}</h3><p>${d.carModel||'Avtomobil'} · ${d.carNumber||'Raqam kiritilmagan'}</p><p>${d.availableSeats||0}/${d.totalSeats||0} bo‘sh o‘rin</p><button id="endRouteBtn" class="secondary">Yo‘nalishni yakunlash</button>`;document.querySelector('#endRouteBtn')?.addEventListener('click',endRoute);}catch(error){toast(error.message);} }

for(const button of document.querySelectorAll('.bottom-nav button'))button.addEventListener('click',()=>{document.querySelectorAll('.bottom-nav button').forEach(b=>b.classList.remove('active'));button.classList.add('active');for(const id of ['home','route','orders','profile'])document.querySelector('#'+id).hidden=id!==button.dataset.page;if(button.dataset.page==='profile')loadProfile();});
document.querySelector('#startRouteBtn').addEventListener('click',startRoute);
document.querySelector('#routeSelect').addEventListener('change',async()=>{const data=await apiRequest('/api/routes');const route=data.routes.find(r=>r._id===document.querySelector('#routeSelect').value);if(route)fillStops(route);});

(async()=>{try{await auth();await loadRoutes();await restoreRoute();}catch(error){toast(error.message);}})();
