import { enableCompileCache } from 'node:module';

enableCompileCache(process.env.RELAYBOOK_SPIKE_CACHE_DIR);
await import('./minimal.mjs');
