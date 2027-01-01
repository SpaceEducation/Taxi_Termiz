# TAXIBOT

Termiz va Surxondaryo yo‘nalishlari uchun Telegram Mini App taxi platformasi.

## Talablar

- Node.js 20+
- MongoDB yoki MongoDB Atlas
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

`bot:setup`dan oldin `.env` ichida HTTPS Mini App URL’lar bo‘lishi kerak:

```text
DRIVER_WEB_APP_URL=https://sizning-domeningiz.vercel.app/driver/
CLIENT_WEB_APP_URL=https://sizning-domeningiz.vercel.app/client/
```

- `npm run bot:setup`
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

Haydovchi va yo‘lovchi shaxsiy chatda `/start` orqali botning o‘zida ro‘yxatdan o‘tishi mumkin. Ismni Telegram tugmasi yoki matn bilan, telefonni o‘z kontaktini yuborish tugmasi bilan kiriting. Haydovchi qo‘shimcha ravishda avtomobil rusumi va davlat raqamini kiritadi. Uzilgan ro‘yxatdan o‘tish `/start` bilan davom ettiriladi. Mavjud Mini App va API ishlashda davom etadi.

Avtomatlashtirilgan lokal tekshiruvlar: `npm test` va `npm run check`. Testlar Telegram yoki MongoDB serveriga ulanmaydi.

## Vercel deployment

1. Loyihani GitHub’ga yuklang.
2. Repository’ni Vercel’dan import qiling.
3. Vercel Project Settings → Environment Variables bo‘limiga barcha production qiymatlarini kiriting.
4. Vercel domenini oling.
5. Web App va webhook URL’larini environment’da domen bilan yangilang.
6. `npm run webhook:set` skriptini local terminalda ishga tushiring.
7. `/api/health` endpointini tekshiring.

`.env` GitHub’ga yuklanmaydi va frontendga bot tokenlari yuborilmaydi.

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
