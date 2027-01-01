import mongoose from 'mongoose';

const orderSchema = new mongoose.Schema({
  passengerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Passenger', required: true, index: true },
  driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver' },
  creationDriverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver' },
  quotedFare: { type: Number, min: 0, max: 1000000000, validate: Number.isSafeInteger },
  creationQuotedFare: { type: Number, min: 0, max: 1000000000, validate: Number.isSafeInteger },
  offerExpiresAt: { type: Date },
  botManaged: { type: Boolean, default: false },
  excludedDriverIds: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Driver' }], default: [] },
  routeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Route', required: true, index: true },
  fromStop: { type: Number, required: true, min: 0 },
  toStop: { type: Number, required: true, min: 0 },
  status: { type: String, enum: ['pending', 'accepted', 'in_progress', 'completed', 'cancelled'], default: 'pending', index: true },
  seats: { type: Number, required: true, min: 1, max: 12, default: 1 },
  createdAt: { type: Date, default: Date.now, index: true }
});

orderSchema.index({ driverId: 1, status: 1, createdAt: -1 });
orderSchema.index({ passengerId: 1, status: 1, createdAt: -1 });
orderSchema.index({ status: 1, offerExpiresAt: 1 });

export default mongoose.models.Order || mongoose.model('Order', orderSchema);
