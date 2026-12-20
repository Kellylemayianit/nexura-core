// Cloudflare Workers entry point.
// Bindings (wrangler.jsonc) and secrets (Worker settings):
//   DB              D1 database. Holds all platform state. Without it the platform APIs answer 503.
//   AI              Workers AI binding. Optional: needed only for providers of type "workers-ai".
//   NEXURA_CACHE    KV namespace. Optional: caches AI responses. Without it the cache uses D1.
//   API_KEY         key for the legacy ramp simulation routes. If unset, those routes are locked.
//   ADMIN_KEY       key for /v1/admin/*, the ramp simulation's admin actions. If unset, those answer 503.
//   ATTESTOR_KEY    key for the ramp simulation's attest route. If unset, it answers 503.
//   CALLBACK_TOKEN  secret path segment for Daraja callbacks. If unset, callbacks are disabled.
//   ENCRYPTION_KEY  base64 of 32 random bytes. Needed to store customers' AI provider keys.
import { handle, createStore } from './handler.js';
import { KVCache } from './store.js';

const store = createStore(); // note: no random values or async work here; Workers forbids that in global scope

export default {
  fetch(request, env, executionCtx) {
    return handle(request, store, {
      waitUntil: (promise) => executionCtx?.waitUntil(promise), // lets stream logging finish after the client has gone
      apiKey: env?.API_KEY, // unset = that role answers 503 (closed)
      db: env?.DB,
      ai: env?.AI, // Workers AI binding (optional)
      cache: env?.NEXURA_CACHE ? new KVCache(env.NEXURA_CACHE) : undefined,
      adminKey: env?.ADMIN_KEY,
      attestorKey: env?.ATTESTOR_KEY,
      callbackToken: env?.CALLBACK_TOKEN,
      encryptionKey: env?.ENCRYPTION_KEY,
    });
  },
};
