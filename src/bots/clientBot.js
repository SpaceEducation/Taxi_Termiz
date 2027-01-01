import { handleBookingUpdate } from './bookingBot.js';

export async function handleClientUpdate(update) {
  await handleBookingUpdate(update, 'passenger');
}
