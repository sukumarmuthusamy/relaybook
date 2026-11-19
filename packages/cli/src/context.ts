// Shared setup for commands: the data folder, config, masker, log and project.

import { claudeCodeAdapter, claudeRoot, codexAdapter, codexRoot } from '@relaybook/adapters';
import type { Adapter, Config, GitRunner, Home } from '@relaybook/core';
import {
  ConfigError,
  gitExecutable,
  HomeError,
  insideGitCheckout,
  loadConfig,
  Logger,
  Masker,
  ProjectResolver,
  resolveHome,
  REVIEW_GIT_TIMEOUT_MS,
  syncGitRunner,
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

/**
 * The project for review commands, or null when it can't be told. A review is filed under
 * the project's id, which is a commit when git answers and a path when it doesn't, so a lookup
 * that fell back to the path because git ran out of time (or because the repository's config
 * is not safe to ask) must not be used: it would file the record where later lookups, which
 * do get the commit, never look. It is null for a folder in a git checkout whose id did not
 * come from a commit: git gave no answer, gave the top folder but ran out of time before the
 * root commit (so `info.root` is set and `info.source` is still `path`), or the repository has
 * no commits yet (it can't hold a review). The lookup is made afresh each time and given the
 * longer review time limit.
 */
export function reviewProject(
  ctx: Context,
  git: GitRunner = syncGitRunner(REVIEW_GIT_TIMEOUT_MS),
  hasGit: boolean = gitExecutable() !== null,
): string | null {
  const info = new ProjectResolver(git, null).resolve(ctx.io.cwd);
  if (hasGit && info.source !== 'git' && insideGitCheckout(ctx.io.cwd)) return null;
  return ctx.masker.mask(info.id);
}
