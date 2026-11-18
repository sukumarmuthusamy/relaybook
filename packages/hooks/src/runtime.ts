// What a hook needs from the rest of Relaybook, loaded only by the paths that need it.
//
// The stop path never imports this file. Session start and the background sync do, and
// they load core and the adapters only here, so the stop path stays as light as `node:fs`.

import type { Adapter, Config, Home, Logger, Masker, ProjectResolver } from '@relaybook/core';
import { homedir } from 'node:os';

export interface Runtime {
  home: Home;
  config: Config;
  masker: Masker;
  log: Logger;
  projects: ProjectResolver;
  adapters: Adapter[];
}

/**
 * The same setup the command line uses: the data folder, the configuration, the masker,
 * the log and the adapters of the tools that are switched on. Throws when the data folder
 * or the configuration can't be used; callers turn that into an empty answer.
 */
export async function loadRuntime(env: NodeJS.ProcessEnv): Promise<Runtime> {
  const [core, adapters] = await Promise.all([
    import('@relaybook/core'),
    import('@relaybook/adapters'),
  ]);
  const user = env['HOME'] ?? env['USERPROFILE'] ?? homedir();
  const home = core.resolveHome(env, user);
  const config = core.loadConfig(home.config);
  const masker = new core.Masker({ userRules: config.mask.rules, allow: config.mask.allow });
  const log = new core.Logger({
    dir: home.logs,
    maxBytes: config.log.maxBytes,
    keep: config.log.keep,
    mask: (t) => masker.mask(t),
  });
  return {
    home,
    config,
    masker,
    log,
    projects: new core.ProjectResolver(),
    adapters: [
      adapters.claudeCodeAdapter(adapters.claudeRoot(env, user)),
      adapters.codexAdapter(adapters.codexRoot(env, user)),
    ].filter((a) => core.toolEnabled(config, a.tool)),
  };
}
