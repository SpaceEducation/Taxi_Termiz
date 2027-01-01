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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.set('trust proxy', 1);
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    if (env.allowedOrigins.length === 0 || env.allowedOrigins.includes(origin)) return callback(null, true);
    callback(new Error('CORS domeni ruxsat etilmagan'));
  },
  credentials: true
}));
app.use(express.json({ limit: '100kb' }));
app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false }));

app.use('/driver', express.static(path.join(__dirname, '../..', 'public/driver')));
app.use('/client', express.static(path.join(__dirname, '../..', 'public/client')));
app.use('/shared', express.static(path.join(__dirname, '../..', 'public/shared')));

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
    timestamp: new Date().toISOString()
  });
});

app.use('/api/auth', authRoutes);
app.use('/api/driver', driverRoutes);
app.use('/api/drivers', passengerRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/location', locationRoutes);
app.use('/api/routes', routeRoutes);
app.use('/api/webhooks', webhookRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
