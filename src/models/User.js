import mongoose from 'mongoose';

const userSchema = new mongoose.Schema({
  telegramId: { type: String, required: true, unique: true, index: true },
  role: { type: String, enum: ['driver', 'passenger'], required: true },
  fullName: { type: String, trim: true, maxlength: 120 },
  phone: { type: String, trim: true, maxlength: 32 },
  registration: {
    step: { type: String, enum: ['name', 'phone', 'carModel', 'carNumber', 'complete'] },
    carModel: { type: String, trim: true, maxlength: 80 },
    carNumber: { type: String, trim: true, maxlength: 30 },
    lastMessageId: Number,
    completed: { type: Boolean, default: false }
  },
  botState: {
    step: { type: String, enum: ['route', 'from', 'to', 'seats', 'drivers', 'creating', 'offered', 'choice', 'trips', 'originRegion', 'originPlace', 'destRegion', 'destPlace', 'fare', 'review', 'resolving', 'settings'] },
    nonce: { type: String, maxlength: 16 },
    routeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Route' },
    fromStop: { type: Number, min: 0 },
    toStop: { type: Number, min: 0 },
    seats: { type: Number, min: 1, max: 12 },
    originRegion: { type: String, maxlength: 32 },
    originPlace: { type: String, maxlength: 32 },
    destRegion: { type: String, maxlength: 32 },
    destPlace: { type: String, maxlength: 32 },
    fare: { type: Number, min: 0, max: 1000000000 },
    fareAfterMessageId: Number,
    nationwide: Boolean,
    noRoute: Boolean,
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },
    selectedDriverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver' },
    quotedFare: { type: Number, min: 0, max: 1000000000, validate: Number.isSafeInteger },
    fareQuoteVersion: { type: Number, enum: [1] },
    operation: { type: String, enum: ['create', 'assign'] },
    updatedAt: Date
  },
  lastFareMessageId: Number,
  createdAt: { type: Date, default: Date.now }
});

export default mongoose.models.User || mongoose.model('User', userSchema);
