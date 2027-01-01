import { Router } from 'express';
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

async function processWebhook(req, res, bot, handler, secret) {
  if (!secretMatches(req, secret)) return res.status(401).json({ success: false });
  res.status(200).json({ success: true });

  try {
    await connectDatabase();
    if (!Number.isInteger(req.body?.update_id)) return;
    const firstInsert = await WebhookUpdate.updateOne(
      { bot, updateId: req.body.update_id },
      { $setOnInsert: { bot, updateId: req.body.update_id } },
      { upsert: true }
    );
    if (firstInsert.upsertedCount !== 1) return;
    await handler(req.body);
  } catch (error) {
    console.error('[WEBHOOK_ERROR]', { bot, updateId: req.body?.update_id });
  }
}

router.post('/taxi', (req, res) => processWebhook(req, res, 'taxi', handleTaxiUpdate, env.taxiWebhookSecret));
router.post('/client', (req, res) => processWebhook(req, res, 'client', handleClientUpdate, env.clientWebhookSecret));

export default router;
