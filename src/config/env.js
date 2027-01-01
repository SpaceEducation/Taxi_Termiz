import 'dotenv/config';

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT || 5000),
  mongodbUri: process.env.MONGODB_URI || process.env.MONGO_URI,
  taxiBotToken: process.env.TAXI_BOT_TOKEN || process.env.BOT_TAXI,
  clientBotToken: process.env.CLIENT_BOT_TOKEN || process.env.BOT_CLIENT,
  webhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET,
  taxiWebhookSecret: process.env.TAXI_WEBHOOK_SECRET || process.env.TELEGRAM_WEBHOOK_SECRET,
  clientWebhookSecret: process.env.CLIENT_WEBHOOK_SECRET || process.env.TELEGRAM_WEBHOOK_SECRET,
  taxiWebhookUrl: process.env.TAXI_WEBHOOK_URL,
  clientWebhookUrl: process.env.CLIENT_WEBHOOK_URL,
  driverWebAppUrl: process.env.DRIVER_WEB_APP_URL,
  clientWebAppUrl: process.env.CLIENT_WEB_APP_URL,
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((item) => item.trim()).filter(Boolean),
  gpsMaxAccuracyMeters: Number(process.env.GPS_MAX_ACCURACY_METERS || 150),
  initDataMaxAgeSeconds: Number(process.env.INIT_DATA_MAX_AGE_SECONDS || 86400)
};

export function validateRequiredEnv({ requireDatabase = false, requireBots = false } = {}) {
  const missing = [];
  if (requireDatabase && !env.mongodbUri) missing.push('MONGODB_URI');
  if (requireBots && !env.taxiBotToken) missing.push('TAXI_BOT_TOKEN');
  if (requireBots && !env.clientBotToken) missing.push('CLIENT_BOT_TOKEN');
  if (missing.length) {
    throw new Error(`Missing required environment configuration: ${missing.join(', ')}`);
  }
}
