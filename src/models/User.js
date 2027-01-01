import mongoose from 'mongoose';

const userSchema = new mongoose.Schema({
  telegramId: { type: String, required: true, unique: true, index: true },
  role: { type: String, enum: ['driver', 'passenger'], required: true },
  fullName: { type: String, trim: true, maxlength: 120 },
  phone: { type: String, trim: true, maxlength: 32 },
  createdAt: { type: Date, default: Date.now }
});

export default mongoose.models.User || mongoose.model('User', userSchema);
