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
  createdAt: { type: Date, default: Date.now }
});

export default mongoose.models.User || mongoose.model('User', userSchema);
