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
    step: { type: String, enum: ['route', 'from', 'to', 'seats', 'drivers', 'creating', 'offered'] },
    nonce: { type: String, maxlength: 16 },
    routeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Route' },
    fromStop: { type: Number, min: 0 },
    toStop: { type: Number, min: 0 },
    seats: { type: Number, min: 1, max: 12 },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },
    selectedDriverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver' },
    operation: { type: String, enum: ['create', 'assign'] },
    updatedAt: Date
  },
  createdAt: { type: Date, default: Date.now }
});

export default mongoose.models.User || mongoose.model('User', userSchema);
