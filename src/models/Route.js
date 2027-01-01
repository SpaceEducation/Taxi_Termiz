import mongoose from 'mongoose';

const stopSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  latitude: { type: Number, required: true, min: -90, max: 90 },
  longitude: { type: Number, required: true, min: -180, max: 180 },
  order: { type: Number, required: true, min: 0 }
}, { _id: false });

const routeSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, unique: true },
  orderedStops: { type: [stopSchema], default: [] },
  coordinates: { type: [[Number]], default: [] },
  isActive: { type: Boolean, default: true, index: true }
}, { timestamps: true });

routeSchema.index({ 'orderedStops.name': 1 });

export default mongoose.models.Route || mongoose.model('Route', routeSchema);
