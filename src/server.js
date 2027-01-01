import { connectDatabase } from './config/database.js';
import { env } from './config/env.js';
import app from './app.js';

await connectDatabase();

app.listen(env.port, () => {
  console.log(`TAXIBOT server ${env.port}-portda ishga tushdi`);
});
