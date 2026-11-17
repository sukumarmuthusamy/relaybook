#!/usr/bin/env node
// The relaybook entry point.
//
// Node 24 before 24.15 prints an ExperimentalWarning when node:sqlite loads. It's
// filtered here, before anything loads SQLite, so stdout and stderr carry only
// Relaybook's own output. Other warnings still print.

process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.name === 'ExperimentalWarning' && /SQLite/i.test(w.message)) return;
  process.stderr.write(`${w.name}: ${w.message}\n`);
});

const { main } = await import('./main.ts');
const code = await main(process.argv.slice(2));
process.exitCode = code;
