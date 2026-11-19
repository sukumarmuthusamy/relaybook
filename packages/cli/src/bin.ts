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
const code = await main(process.argv.slice(2), undefined, async (ctx) => {
  // Loaded only for this command, so the others start without the MCP package.
  const [{ serveStdio }, { currentProject, reviewProject }] = await Promise.all([
    import('@relaybook/mcp'),
    import('./context.ts'),
  ]);
  let project: string | null | undefined;
  let review: string | null = null;
  return serveStdio({
    home: ctx.home,
    masker: ctx.masker,
    log: ctx.log,
    project: () => (project ??= currentProject(ctx)),
    // Not remembered while it is null, so a later call can succeed once git answers.
    reviewProject: () => (review ??= reviewProject(ctx)),
    handoff: {
      adapters: ctx.adapters,
      cwd: ctx.io.cwd,
      projects: ctx.projects,
      ambiguityWindowMs: ctx.config.handoff.ambiguityMinutes * 60_000,
    },
  });
});
process.exitCode = code;
