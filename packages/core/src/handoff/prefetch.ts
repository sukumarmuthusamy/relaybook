// Starting git before it is known to be needed.
//
// A session start spends most of its time waiting: for modules to load, then for git. Git
// runs in its own processes, so it can run while this one loads modules and reads the
// index. A prefetch starts the calls a handoff will make for a folder (its project, its
// uncommitted files, its newest commits) at once, and the handoff uses them if it wants
// them. Nothing here is run with different rules than the rest: the calls are the same
// hardened ones, so a repository that names a program to run is still refused. A prefetch
// nobody reads costs a few short processes and changes nothing.
//
// This file imports only what git needs, so a caller can load it first and start the
// calls before it loads the rest of core (`@relaybook/core/prefetch`).

import type { ProjectInfo } from '../project.ts';
import { projectOfAsync, runGitAsync } from '../project.ts';
import type { AsyncGit, GitAhead } from './git.ts';
import { RECENT_LOG_ARGS, runGitHardened, STATUS_ARGS } from './git.ts';

export class GitPrefetch implements GitAhead {
  readonly cwd: string;
  readonly status: Promise<string | null>;
  readonly recent: Promise<string | null>;
  readonly project: Promise<ProjectInfo>;

  constructor(
    cwd: string,
    git: AsyncGit = runGitHardened,
    projectGit: typeof runGitAsync = runGitAsync,
  ) {
    this.cwd = cwd;
    // None of these rejects: a failed call is null, and a folder with no repository is its path.
    this.status = git(cwd, STATUS_ARGS);
    this.recent = git(cwd, RECENT_LOG_ARGS);
    this.project = projectOfAsync(cwd, projectGit);
  }
}
