# TAXIBOT

Termiz va Surxondaryo yo‘nalishlari uchun ikki Telegram botli taksi platformasi. Mavjud Mini App va API saqlangan, yangi bot buyurtmalari ularga bog‘liq emas.

## Talablar

- Node.js 20+
- Tranzaksiyalarni qo‘llaydigan MongoDB replica set yoki sharded cluster (masalan, MongoDB Atlas)
- Ikki Telegram bot tokeni
- Telegram Bot HTTPS webhook domeni
- Vercel deployment uchun GitHub repository

## O‘rnatish

1. `npm install`
2. `.env.example` faylidagi nomlardan foydalanib `.env` yarating.
3. Mavjud `.env` faylini o‘zgartirmang; aliaslar qo‘llab-quvvatlanadi:
   - `MONGODB_URI` yoki `MONGO_URI`
   - `TAXI_BOT_TOKEN` yoki `BOT_TAXI`
   - `CLIENT_BOT_TOKEN` yoki `BOT_CLIENT`
4. `npm run routes:seed` bilan asosiy yo‘nalishni yarating.
5. `npm run dev` bilan lokal ishga tushiring.

## Lokal ishga tushirish

- Server: `http://localhost:5000`
- Health: `http://localhost:5000/api/health`
- Haydovchi: `http://localhost:5000/driver/`
- Yo‘lovchi: `http://localhost:5000/client/`

Telegram Mini App initData faqat Telegram ichida ishlaydi. Lokal test uchun Telegram Web App orqali oching.

## Telegram bot sozlash

- `npm run bot:setup` — ikkala botning avvalgi Mini App menyusini Telegram’da standart menyuga almashtiradi va natijani tekshiradi. Bot tokenlari environment’da sozlangan bo‘lishi kerak. Telegram’ning standart buyruqlar menyusi ko‘rinishi mumkin.
- `npm run webhook:check`
- `npm run webhook:set`
- `npm run webhook:delete`

Webhook URL’lar kerakli environment nomlari:

```text
TAXI_WEBHOOK_URL=https://sizning-domeningiz.vercel.app/api/webhooks/taxi
CLIENT_WEBHOOK_URL=https://sizning-domeningiz.vercel.app/api/webhooks/client
TAXI_WEBHOOK_SECRET=... 
CLIENT_WEBHOOK_SECRET=...
```

Webhooklarni faqat HTTPS domen tayyor bo‘lganda ulang. Webhook secret Telegram `setWebhook` so‘roviga ham, endpointni tekshiruvga ham bir xil yuboriladi.

Haydovchi va yo‘lovchi shaxsiy chatda `/start` orqali botning o‘zida ro‘yxatdan o‘tishi mumkin. Ismni Telegram tugmasi yoki matn bilan, telefonni o‘z kontaktini yuborish tugmasi bilan kiriting. Haydovchi qo‘shimcha ravishda avtomobil rusumi va davlat raqamini kiritadi. Uzilgan ro‘yxatdan o‘tish `/start` bilan davom ettiriladi. Bot buyurtmalari uchun Mini App yoki GPS talab qilinmaydi.

Haydovchi yo‘nalish va sig‘imni tanlab faollashadi; yo‘lovchi yo‘nalish va o‘rinlarni tasdiqlab haydovchini tanlaydi. Taklif ikki daqiqa davomida qabul qilinishi mumkin. Bekor qilish band qilingan joylarni qaytaradi; safarni yakunlash esa o‘rinlarni keyingi yo‘nalish sozlanguncha bandligicha qoldiradi. Faol buyurtmalar mavjud bo‘lsa sig‘im va yo‘nalishni qayta sozlash bloklanadi.

Haydovchi `Ishni boshlash` orqali jo‘nash va borish hududi hamda shahar/tumanni, sig‘imni va so‘mdagi narxni kiritib tasdiqlaydi. Keyin ishni tugatish, profil sozlamalari, balans, faol buyurtmalar, tarix va yordam menyusi ko‘rinadi. Balans hozircha amalga oshirilmagan, to‘lov yechilmaydi.

O‘zbekiston bo‘ylab tanlovdagi manzillar katalogi manbasi va cheklovlari [src/data/README.md](src/data/README.md) faylida. Ushbu yo‘nalishlar faqat aniq jo‘nash–borish juftligi bo‘yicha moslashadi; oraliq manzillar yoki avvalgi yo‘nalish zanjiri bilan avtomatik birlashtirilmaydi. Avvalgi yo‘nalishlar alohida tanlov sifatida saqlanadi. Narxning pul birligi so‘m; hisob-kitob yoki to‘lov funksiyasi qo‘shilmagan.

Telefon raqami faqat buyurtma ishtirokchilariga oddiy matn sifatida ko‘rsatiladi. `tel:` inline tugmasining Android va iOS Telegram versiyalarida ishlashi tekshirilmagan; avtomatik qo‘ng‘iroq va’da qilinmaydi. Yordam aloqasi uchun `BOT_SUPPORT_CONTACT` sozlanadi.

Avtomatlashtirilgan lokal tekshiruvlar: `npm test` va `npm run check`. Oddiy testlar tashqi xizmatlarni taqlid qiladi; `MONGODB_TEST_URI` ko‘rsatilsa, integratsiya testlari alohida vaqtinchalik bazalar yaratib o‘chiradi. Ishlab chiqarish bazasidan test uchun foydalanmang.

## Vercel deployment

1. Loyihani GitHub’ga yuklang.
2. Repository’ni Vercel’dan import qiling.
3. Vercel Project Settings → Environment Variables bo‘limiga barcha production qiymatlarini kiriting.
4. Vercel domenini oling.
5. Webhook URL’larini environment’da domen bilan yangilang.
6. `npm run webhook:set` skriptini local terminalda ishga tushiring.
7. `/api/health` endpointini tekshiring.

`.env` GitHub’ga yuklanmaydi va frontendga bot tokenlari yuborilmaydi.

## Expired-offer scheduler

`POST /api/expiry/run` is protected by `Authorization: Bearer <CRON_SECRET>`.
Set a long, random, whitespace-free `CRON_SECRET` in the server's environment;
do not commit it, put it in a URL, or expose it to clients. A missing or invalid
server secret returns 503; incorrect or missing credentials return 401.

Configure an external scheduler to send the authenticated HTTPS POST to
`/api/expiry/run` every minute, including the bearer header, and alert/retry on
non-2xx responses. No in-process interval runs, and no new job is created on
polls. Do not assume Vercel's free plan provides per-minute cron scheduling;
use a scheduler that supports this frequency, POST, and secret headers.

Expiration, excluding the previous driver, and inserting a unique outbox event
commit in one majority-write transaction. MongoDB must support transactions:
use a replica set (including a single-node replica set for development) or a
sharded cluster, not a standalone server. Ensure the application can create the
outbox collection and indexes. The outbox primary key uniquely identifies the
order, driver, and offer deadline even before secondary indexes are built.
Configure the client bot token and ensure the passenger has started that bot.

Each invocation scans at most 50 expired offers and claims at most 20 outbox
records. Claims are durable, fenced with unique tokens, and expire after two
minutes; later invocations recover abandoned claims. Send failures are retried
after one minute with exponential backoff capped at one hour. Delivery is
at-least-once: a crash, timeout, or expired lease after Telegram accepts a send
may result in duplicates. Notifications contain a button using the existing
passenger selection flow. The order is checked immediately before sending;
if cancelled or assigned, the event is suppressed. A change racing the actual
Telegram call cannot be prevented, but the button checks the current order state.

Expiry is not exact at two minutes: scheduler cadence, backlog, retries,
database/Telegram availability and request timeouts all add latency. Monitor
non-2xx responses, the returned error counters, old pending/processing records,
and the outbox backlog; scale scheduling and batch processing if necessary.
Terminal `delivered` and `suppressed` events remain in the database; manage
their retention operationally without deleting pending or processing events.
Optional real transaction tests use a disposable database on the replica set
specified by `MONGODB_TEST_URI`; ordinary tests mock external services.

## Asosiy API

- `POST /api/auth/telegram`
- `GET /api/driver/me`
- `POST /api/driver/start-route`
- `POST /api/driver/end-route`
- `POST /api/driver/location`
- `GET /api/driver/active-route`
- `GET /api/routes`
- `GET /api/drivers/nearby`
- `POST /api/orders`
- `GET /api/orders/my`
- `POST /api/orders/:id/accept`
- `POST /api/orders/:id/cancel`
- `GET /api/health`

## Yo‘nalish mosligi

Moslashtirish yo‘lovchi va haydovchi marshrutdagi stop tartiblari bo‘yicha hal qilinadi. Qarama-qarshi yoki boshqa yo‘nalish buyurtmalari ko‘rsatilmaydi.
