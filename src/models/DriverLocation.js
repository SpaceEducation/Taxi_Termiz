import mongoose from 'mongoose';

const locationSchema = new mongoose.Schema({
  driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', required: true, index: true },
  latitude: { type: Number, required: true, min: -90, max: 90 },
  longitude: { type: Number, required: true, min: -180, max: 180 },
  accuracy: { type: Number, required: true, min: 0 },
  timestamp: { type: Date, required: true, default: Date.now }
});

locationSchema.index({ driverId: 1, timestamp: -1 });
locationSchema.index({ timestamp: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 7 });

export default mongoose.models.DriverLocation || mongoose.model('DriverLocation', locationSchema);
