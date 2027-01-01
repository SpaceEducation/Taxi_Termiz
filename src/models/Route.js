import mongoose from 'mongoose';

const stopSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  latitude: { type: Number, min: -90, max: 90 },
  longitude: { type: Number, min: -180, max: 180 },
  order: { type: Number, required: true, min: 0 }
}, { _id: false });

const routeSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, unique: true },
  kind: { type: String, enum: ['point_to_point'] },
  pointIds: { type: [String], default: undefined },
  orderedStops: {
    type: [stopSchema], default: [],
    validate: {
      validator(stops) {
        // Update validators run with a Query as `this`, rather than a document.
        const update = this instanceof mongoose.Query ? this.getUpdate() : null;
        const kind = update ? (update.$set?.kind ?? update.$setOnInsert?.kind ?? update.kind) : this.kind;
        return kind === 'point_to_point' || stops.every((stop) => stop != null && stop.latitude != null && stop.longitude != null);
      },
      message: 'Regular route stops require latitude and longitude'
    }
  },
  coordinates: { type: [[Number]], default: [] },
  isActive: { type: Boolean, default: true, index: true }
}, { timestamps: true });

routeSchema.index({ 'orderedStops.name': 1 });

export default mongoose.models.Route || mongoose.model('Route', routeSchema);
