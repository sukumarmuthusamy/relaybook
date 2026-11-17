// Starts a detached child and exits at once, the way a hook would hand off work.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const marker = process.argv[2];
if (marker === undefined) process.exit(2);
const child = spawn(
  process.execPath,
  [fileURLToPath(new URL('./detach-child.mjs', import.meta.url)), marker],
  { detached: true, stdio: 'ignore', windowsHide: true },
);
child.unref();
process.exit(0);
