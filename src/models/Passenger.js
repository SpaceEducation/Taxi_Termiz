import mongoose from 'mongoose';

const passengerSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
  fullName: { type: String, trim: true, maxlength: 120 },
  phone: { type: String, trim: true, maxlength: 32 }
}, { timestamps: true });

export default mongoose.models.Passenger || mongoose.model('Passenger', passengerSchema);
