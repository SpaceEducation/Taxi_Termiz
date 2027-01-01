import { connectDatabase, disconnectDatabase } from '../src/config/database.js';
import Route from '../src/models/Route.js';

const stops = [
  ['Termiz', 37.2242, 67.2783],
  ['Jarqo‘rg‘on', 37.5090, 67.4126],
  ['Qo‘mqo‘rg‘on', 37.8270, 67.5800],
  ['Sho‘rchi', 38.0123, 67.7897],
  ['Denov', 38.2695, 67.8982],
  ['Sariosiyo', 38.4137, 67.9582]
];

await connectDatabase();
await Route.findOneAndUpdate({ name: 'Termiz — Sariosiyo' }, {
  name: 'Termiz — Sariosiyo',
  isActive: true,
  orderedStops: stops.map(([name, latitude, longitude], order) => ({ name, latitude, longitude, order })),
  coordinates: stops.map(([, latitude, longitude]) => [latitude, longitude])
}, { upsert: true, new: true, setDefaultsOnInsert: true });
console.log('Asosiy yo‘nalish yaratildi yoki yangilandi');
await disconnectDatabase();
