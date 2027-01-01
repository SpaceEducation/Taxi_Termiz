import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  bot: { type: String, enum: ['taxi', 'client'], required: true },
  updateId: { type: Number, required: true },
  status: { type: String, enum: ['processing', 'completed'] },
  claimToken: String,
  leaseUntil: Date,
  processedAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 7 }
});
schema.index({ bot: 1, updateId: 1 }, { unique: true });

export default mongoose.models.WebhookUpdate || mongoose.model('WebhookUpdate', schema);
