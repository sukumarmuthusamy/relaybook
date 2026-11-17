// Shared setup for commands: the data folder, config, masker, log and project.

import { claudeCodeAdapter, claudeRoot, codexAdapter, codexRoot } from '@relaybook/adapters';
import type { Adapter, Config, Home } from '@relaybook/core';
import {
  ConfigError,
  HomeError,
  loadConfig,
  Logger,
  Masker,
  ProjectResolver,
  resolveHome,
  toolEnabled,
} from '@relaybook/core';
import { homedir } from 'node:os';
import type { Io } from './io.ts';
import { CliError } from './io.ts';

export interface Context {
  io: Io;
  home: Home;
  config: Config;
  masker: Masker;
  log: Logger;
  projects: ProjectResolver;
  adapters: () => Adapter[];
}

export function createContext(io: Io): Context {
  let home: Home;
  let config: Config;
  try {
    home = resolveHome(io.env, io.env['HOME'] ?? io.env['USERPROFILE'] ?? homedir());
    config = loadConfig(home.config);
  } catch (err) {
    if (err instanceof HomeError || err instanceof ConfigError)
      throw new CliError('config', err.message, err.fix);
    throw err;
  }
  const masker = new Masker({ userRules: config.mask.rules, allow: config.mask.allow });
  const log = new Logger({
    dir: home.logs,
    maxBytes: config.log.maxBytes,
    keep: config.log.keep,
    mask: (t) => masker.mask(t),
  });
  const userHome = io.env['HOME'] ?? io.env['USERPROFILE'] ?? homedir();
  return {
    io,
    home,
    config,
    masker,
    log,
    projects: new ProjectResolver(),
    adapters: () =>
      [
        claudeCodeAdapter(claudeRoot(io.env, userHome)),
        codexAdapter(codexRoot(io.env, userHome)),
      ].filter((a) => toolEnabled(config, a.tool)),
  };
}

/**
 * The current project as the index stores it: the project id of the working folder,
 * through the same masker as stored events.
 */
export function currentProject(ctx: Context): string {
  return ctx.masker.mask(ctx.projects.resolve(ctx.io.cwd).id);
}
