import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  // orderId:driverId:deadline is a unique identity for an expired offer.
  _id: { type: String },
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true },
  // Missing type denotes the original expiry event format.
  type: { type: String, enum: ['offer', 'accepted', 'rejected', 'cancelled', 'completed'] },
  recipient: { type: String, enum: ['passenger', 'driver'] },
  driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver' },
  offerExpiresAt: Date,
  excludedDriverIds: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Driver' }], default: undefined },
  status: { type: String, enum: ['pending', 'processing', 'delivered', 'suppressed'], required: true },
  attempts: { type: Number, default: 0 },
  nextAttemptAt: { type: Date, default: Date.now },
  leaseUntil: Date,
  leaseToken: String,
  deliveredAt: Date,
  lastError: String
}, { timestamps: true });

schema.index({ status: 1, nextAttemptAt: 1, _id: 1 });
schema.index({ status: 1, leaseUntil: 1, _id: 1 });

export default mongoose.models.NotificationOutbox || mongoose.model('NotificationOutbox', schema);