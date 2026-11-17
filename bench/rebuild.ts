// Rebuilds one home's index in its own process, so peak RSS is the rebuild's alone.
//   node --conditions=source bench/rebuild.ts <home>
import { homeAt, Logger, rebuild } from '@relaybook/core';

const root = process.argv[2];
if (root === undefined) throw new Error('usage: bench/rebuild.ts <home>');
const home = homeAt(root);
const log = new Logger({ dir: home.logs, maxBytes: 1_000_000, keep: 1, mask: (t) => t });
const r = rebuild(home, log);
console.log(JSON.stringify({ ...r, maxRssKiB: process.resourceUsage().maxRSS }));
