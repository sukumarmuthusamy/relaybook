import { writeFileSync } from 'node:fs';

const marker = process.argv[2];
if (marker === undefined) process.exit(2);
setTimeout(() => {
  writeFileSync(marker, String(process.pid));
}, 500);
