// Vercel Functions entry point. Runs the ramp simulation only: the platform APIs need a D1 database,
// which exists on Cloudflare Workers (see src/worker.js), so on Vercel they answer 503.
import { handle, createStore } from '../src/handler.js';

const store = createStore();
const locked = crypto.randomUUID();

export default {
  fetch(request) {
    return handle(request, store, { apiKey: process.env.API_KEY ?? locked, adminKey: process.env.ADMIN_KEY, attestorKey: process.env.ATTESTOR_KEY, callbackToken: process.env.CALLBACK_TOKEN });
  },
};
