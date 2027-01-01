import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { runExpiry } from '../services/expiryService.js';

async function connectForExpiry() {
  try {
    await connectDatabase();
  } catch (error) {
    // The shared connector caches a rejected initial promise; clear it only
    // when disconnected so a later scheduled call can attempt to reconnect.
    if (mongoose.connection.readyState === 0) await disconnectDatabase();
    throw error;
  }
}

export function createExpiryRoutes({ connect = connectForExpiry, run = runExpiry } = {}) {
  const router = express.Router();
  router.post('/run', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const secret = process.env.CRON_SECRET;
    if (!secret || secret.length > 4096 || /\s/.test(secret)) {
      return res.status(503).json({ success: false, code: 'cron_not_configured' });
    }

    const authorization = req.get('authorization') || '';
    const match = /^Bearer ([^\s]+)$/i.exec(authorization);
    const supplied = Buffer.from(match?.[1] || '', 'utf8');
    const expected = Buffer.from(secret, 'utf8');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return res.status(401).json({ success: false, code: 'unauthorized' });
    }

    try {
      await connect();
      const result = await run();
      const success = !result.expiryErrors && !result.notificationErrors && !result.lostLeases;
      return res.status(success ? 200 : 503).json({ success, ...result });
    } catch (error) {
      console.error('[EXPIRY_RUN_ERROR]', { error: error.name });
      return res.status(503).json({ success: false, code: 'expiry_processing_failed' });
    }
  });
  return router;
}

export default createExpiryRoutes();