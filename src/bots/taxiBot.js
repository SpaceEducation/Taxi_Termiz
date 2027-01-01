import { handleRegistration } from './registration.js';

export async function handleTaxiUpdate(update) {
  await handleRegistration(update, 'driver');
}
