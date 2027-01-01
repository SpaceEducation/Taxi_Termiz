import { handleRegistration } from './registration.js';

export async function handleClientUpdate(update) {
  await handleRegistration(update, 'passenger');
}
