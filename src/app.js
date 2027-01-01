import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import mongoose from 'mongoose';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectDatabase } from './config/database.js';
import { env } from './config/env.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import authRoutes from './routes/authRoutes.js';
import driverRoutes from './routes/driverRoutes.js';
import passengerRoutes from './routes/passengerRoutes.js';
import orderRoutes from './routes/orderRoutes.js';
import locationRoutes from './routes/locationRoutes.js';
import routeRoutes from './routes/routeRoutes.js';
import webhookRoutes from './routes/webhookRoutes.js';
import expiryRoutes from './routes/expiryRoutes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.set('trust proxy', 1);
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    let originUrl;
    try { originUrl = new URL(origin); } catch { return callback(new Error('CORS origin format noto‘g‘ri')); }
    const isTelegramOrigin = originUrl.hostname === 'web.telegram.org' || originUrl.hostname.endsWith('.telegram.org');
    const isVercelOrigin = originUrl.hostname.endsWith('.vercel.app');
    const isConfigured = env.allowedOrigins.length === 0 || env.allowedOrigins.includes(origin);
    if (isTelegramOrigin || isVercelOrigin || isConfigured) return callback(null, true);
    callback(new Error('CORS domeni ruxsat etilmagan'));
  },
  credentials: true
}));
app.use(express.json({ limit: '100kb' }));
app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false }));

// Authentication and the fail-closed response do not require a database connection.
app.use('/api/expiry', expiryRoutes);

app.use('/api', async (req, res, next) => {
  try {
    await connectDatabase();
    next();
  } catch (error) {
    res.status(503).json({ success: false, message: 'Ma’lumotlar bazasiga ulanishda xatolik' });
  }
});

const publicRoot = path.resolve(process.cwd(), 'public');
app.use('/driver', express.static(path.join(publicRoot, 'driver')));
app.use('/client', express.static(path.join(publicRoot, 'client')));
app.use('/shared', express.static(path.join(publicRoot, 'shared')));

app.get('/', (req, res) => {
  res.status(200).send(`<!doctype html>
<html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TAXIBOT</title>
<link rel="stylesheet" href="/shared/styles.css"></head><body><main class="container"><div class="card"><h1>TAXIBOT</h1><p>Surxondaryo taxi Telegram Mini App platformasi</p><p><a href="/driver/">Haydovchi Mini App</a></p><p><a href="/client/">Yo‘lovchi Mini App</a></p><p><a href="/api/health">Server holati</a></p></div></main></body></html>`);
});

app.get('/api/health', async (req, res) => {
  let database = 'disconnected';
  try {
    await connectDatabase();
    database = mongoose.connection.readyState === 1 ? 'connected' : 'disconnected';
  } catch {}
  res.status(database === 'connected' ? 200 : 503).json({
    success: database === 'connected',
    service: 'TAXIBOT',
    database,
    taxiBotConfigured: Boolean(env.taxiBotToken),
    clientBotConfigured: Boolean(env.clientBotToken),
    taxiWebhookConfigured: Boolean(env.taxiWebhookUrl),
    clientWebhookConfigured: Boolean(env.clientWebhookUrl),
    timestamp: new Date().toISOString()
  });
});

app.use('/api/auth', authRoutes);
app.use('/api/driver', driverRoutes);
app.use('/api/passenger', passengerRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/location', locationRoutes);
app.use('/api/routes', routeRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/drivers', passengerRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
