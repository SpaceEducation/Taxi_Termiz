import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { connectDatabase } from '../config/database.js';
import WebhookUpdate from '../models/WebhookUpdate.js';
import { handleTaxiUpdate } from '../bots/taxiBot.js';
import { handleClientUpdate } from '../bots/clientBot.js';

const router = Router();

function secretMatches(req, secret) {
  if (!secret) return true;
  return req.get('x-telegram-bot-api-secret-token') === secret;
}

export function createWebhookProcessor({ connect = connectDatabase, Update = WebhookUpdate, uuid = randomUUID } = {}) {
  return async function processWebhook(req, res, bot, handler, secret) {
    if (!secretMatches(req, secret)) return res.status(401).json({ success: false });
    if (!Number.isInteger(req.body?.update_id)) return res.status(400).json({ success: false });
    const updateId = req.body.update_id;
    const claimToken = uuid();
    let claimed = false;
    try {
      await connect();
      const now = new Date();
      const leaseUntil = new Date(now.getTime() + 120_000);
      try {
        await Update.create({ bot, updateId, status: 'processing', claimToken, leaseUntil });
        claimed = true;
      } catch (error) {
        if (error.code !== 11000) throw error;
        const acquired = await Update.findOneAndUpdate(
          { bot, updateId, status: 'processing', leaseUntil: { $lte: now } },
          { $set: { claimToken, leaseUntil } }, { new: true }
        );
        claimed = Boolean(acquired);
        if (!claimed) {
          const existing = await Update.findOne({ bot, updateId });
          // Old records have no status and were already acknowledged by the old handler.
          if (existing && existing.status !== 'processing') return res.status(200).json({ success: true });
          return res.status(503).json({ success: false });
        }
      }
      await handler(req.body);
      const result = await Update.updateOne(
        { bot, updateId, status: 'processing', claimToken },
        { $set: { status: 'completed', processedAt: new Date() }, $unset: { claimToken: 1, leaseUntil: 1 } }
      );
      if (result.modifiedCount !== 1) return res.status(503).json({ success: false });
      return res.status(200).json({ success: true });
    } catch (error) {
      console.error('[WEBHOOK_ERROR]', { bot, updateId, error: error.name });
      if (claimed) {
        try {
          await Update.updateOne({ bot, updateId, status: 'processing', claimToken }, { $set: { leaseUntil: new Date(0) } });
        } catch (releaseError) {
          console.error('[WEBHOOK_RELEASE_ERROR]', { bot, updateId, error: releaseError.name });
        }
      }
      return res.status(500).json({ success: false });
    }
  };
}

const processWebhook = createWebhookProcessor();
router.post('/taxi', (req, res) => processWebhook(req, res, 'taxi', handleTaxiUpdate, env.taxiWebhookSecret));
router.post('/client', (req, res) => processWebhook(req, res, 'client', handleClientUpdate, env.clientWebhookSecret));

export default router;
