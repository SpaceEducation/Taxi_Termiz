import { handleBookingUpdate } from './bookingBot.js';

export async function handleTaxiUpdate(update) {
  await handleBookingUpdate(update, 'driver');
}
