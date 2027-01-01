import mongoose from 'mongoose';

const locationSchema = new mongoose.Schema({ latitude: Number, longitude: Number, accuracy: Number, timestamp: Date }, { _id: false });

const driverSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
  carModel: { type: String, trim: true, maxlength: 80 },
  carNumber: { type: String, trim: true, maxlength: 30 },
  carColor: { type: String, trim: true, maxlength: 40 },
  totalSeats: { type: Number, min: 1, max: 12, default: 4 },
  availableSeats: { type: Number, min: 0, max: 12, default: 4 },
  fare: { type: Number, min: 0, max: 1000000000 },
  isActive: { type: Boolean, default: false, index: true },
  activeRoute: { type: mongoose.Schema.Types.ObjectId, ref: 'Route' },
  direction: { type: String, enum: ['forward', 'reverse'] },
  fromStopIndex: { type: Number, min: 0 },
  toStopIndex: { type: Number, min: 0 },
  pickupAlongRoute: { type: Boolean, default: true },
  currentLocation: locationSchema,
  lastLocationUpdate: Date
}, { timestamps: true });

driverSchema.index({ isActive: 1, activeRoute: 1, direction: 1 });

export default mongoose.models.Driver || mongoose.model('Driver', driverSchema);
