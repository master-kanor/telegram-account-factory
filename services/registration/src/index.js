import 'dotenv/config';
import { startServer } from './server.js';

startServer().catch((err) => {
  console.error(JSON.stringify({ level: 'error', msg: err.message, stack: err.stack }));
  process.exit(1);
});
