// relaybook doctor: one line per check, and one fix line per problem. Read-only.

import type { Home } from '@relaybook/core';
import {
  compareVersions,
  cursorKey,
  listJournal,
  loadCursors,
  lockState,
  META_CLEAN,
  MIN_NODE,
  MIN_SQLITE,
  readJournalFile,
  readReviewLog,
  REVIEW_LIMITS,
  SCHEMA_VERSION,
  sqliteInfo,
  Store,
  StoreError,
} from '@relaybook/core';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { canonicalPath } from '@relaybook/core';
import { CONNECT_TOOLS } from './connect/command.ts';
import { checkConnection, checkHookLog, checkRestores, checkSpool } from './connect/status.ts';
import type { Context } from './context.ts';
import type { Output } from './commands.ts';
import { checkRules, checkRulesWrites } from './rules/status.ts';
import { EXIT, printable, styleFor } from './io.ts';

export type Level = 'ok' | 'warn' | 'fail';

export interface Check {
  name: string;
  level: Level;
  detail: string;
  fix?: string;
}

export function checkNode(version: string = process.versions.node): Check {
  return compareVersions(version, MIN_NODE) >= 0
    ? { name: 'node', level: 'ok', detail: `Node ${version}` }
    : {
        name: 'node',
        level: 'fail',
        detail: `Node ${version} is older than ${MIN_NODE}.`,
        fix: `Install Node ${MIN_NODE} or later.`,
      };
}

export function checkSqlite(): Check {
  try {
    const info = sqliteInfo();
    if (compareVersions(info.version, MIN_SQLITE) < 0)
      return {
        name: 'sqlite',
        level: 'fail',
        detail: `SQLite ${info.version} is older than ${MIN_SQLITE}.`,
        fix: `Install Node ${MIN_NODE} or later.`,
      };
    if (!info.fts5)
      return {
        name: 'sqlite',
        level: 'fail',
        detail: `SQLite ${info.version} has no FTS5.`,
        fix: 'Use an official Node build.',
      };
    return {
      name: 'sqlite',
      level: 'ok',
      detail: `SQLite ${info.version} with FTS5 (node:sqlite ${info.className})`,
    };
  } catch (err) {
    return {
      name: 'sqlite',
      level: 'fail',
      detail: err instanceof StoreError ? err.message : 'node:sqlite could not be loaded.',
      fix: `Install Node ${MIN_NODE} or later.`,
    };
  }
}

/** POSIX: the data folder and everything in it belong to this user, with no group or other bits. */
export function checkModes(root: string): Check {
  const loose: string[] = [];
  const walk = (p: string): void => {
    let st;
    try {
      st = statSync(p);
    } catch {
      return;
    }
    if ((st.mode & 0o077) !== 0) loose.push(path.relative(root, p) || '.');
    if (st.isDirectory()) for (const name of readdirSync(p)) walk(path.join(p, name));
  };
  walk(root);
  if (loose.length === 0)
    return { name: 'permissions', level: 'ok', detail: 'Only you can read the data folder.' };
  return {
    name: 'permissions',
    level: 'fail',
    detail: `Others can read ${String(loose.length)} item(s) in the data folder, such as ${loose[0] ?? ''}.`,
    fix: `Run: chmod -R go-rwx "${root}"`,
  };
}

/** Well-known SIDs that may hold access to a user's files: SYSTEM and Administrators. */
const TRUSTED_SIDS = new Set(['S-1-5-18', 'S-1-5-32-544']);

/**
 * Groups that every installation has, with the same id everywhere. These are safe to name in
 * output. Any other id belongs to one machine, domain or account, so doctor counts it and never
 * prints it: doctor output is what people paste into bug reports.
 */
const WELL_KNOWN_SIDS = new Map([
  ['S-1-1-0', 'Everyone'],
  ['S-1-5-11', 'Authenticated Users'],
  ['S-1-5-32-545', 'Users'],
  ['S-1-15-2-1', 'ALL APPLICATION PACKAGES'],
  ['S-1-15-2-2', 'ALL RESTRICTED APPLICATION PACKAGES'],
]);

/** Names the well-known ids and counts the rest, without printing an id that identifies someone. */
function describeAccounts(sids: string[]): string {
  const named = sids.flatMap((sid) => WELL_KNOWN_SIDS.get(sid) ?? []);
  const unnamed = sids.length - named.length;
  const parts = [...named];
  if (unnamed > 0) parts.push(`${String(unnamed)} other ${unnamed === 1 ? 'account' : 'accounts'}`);
  return parts.join(', ');
}

export interface AclEntry {
  sid: string;
  allow: boolean;
}

/**
 * Windows: reads the folder's ACL with PowerShell Get-Acl, as SIDs so the output
 * doesn't depend on the system language. Read-only; it never changes the ACL.
 */
export function readAcl(dir: string): { user: string; entries: AclEntry[] } | null {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$u = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    'Write-Output "user $u"',
    '$acl = Get-Acl -LiteralPath $env:RELAYBOOK_ACL_PATH',
    'foreach ($a in $acl.Access) {',
    '  $sid = $a.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value',
    '  Write-Output "$($a.AccessControlType) $sid"',
    '}',
  ].join('\n');
  let out: string;
  try {
    out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, RELAYBOOK_ACL_PATH: dir },
    });
  } catch {
    return null;
  }
  return parseAcl(out);
}

export function parseAcl(out: string): { user: string; entries: AclEntry[] } | null {
  let user: string | null = null;
  const entries: AclEntry[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^(user|Allow|Deny) (S-1-[0-9-]+)$/.exec(line.trim());
    if (m?.[2] === undefined) continue;
    if (m[1] === 'user') user = m[2];
    else entries.push({ sid: m[2], allow: m[1] === 'Allow' });
  }
  return user === null ? null : { user, entries };
}

export function checkAcl(
  dir: string,
  read: (d: string) => ReturnType<typeof readAcl> = readAcl,
): Check {
  const acl = read(dir);
  if (acl === null)
    return {
      name: 'permissions',
      level: 'warn',
      detail: 'Could not read the folder ACL with PowerShell.',
      fix: `Check it by hand: Get-Acl "${dir}" | Format-List`,
    };
  const others = [
    ...new Set(
      acl.entries
        .filter((e) => e.allow && e.sid !== acl.user && !TRUSTED_SIDS.has(e.sid))
        .map((e) => e.sid),
    ),
  ];
  if (others.length === 0)
    return {
      name: 'permissions',
      level: 'ok',
      detail: 'Only you, SYSTEM and Administrators can open the data folder.',
    };
  return {
    name: 'permissions',
    level: 'warn',
    detail: `Other accounts can open the data folder: ${describeAccounts(others)}.`,
    fix: "Move RELAYBOOK_HOME into your user profile, or remove those entries in the folder's Security settings.",
  };
}

export function checkLock(home: Home): Check {
  const state = lockState(home.lock);
  if (state === 'free') return { name: 'lock', level: 'ok', detail: 'No writer is running.' };
  if (state === 'held')
    return { name: 'lock', level: 'ok', detail: 'A Relaybook writer is running now.' };
  return {
    name: 'lock',
    level: 'warn',
    detail: 'A writer stopped without releasing the lock.',
    fix: 'The next `relaybook sync` takes it over. Nothing to do.',
  };
}

/**
 * The review logs: the folder and every log in it are plain, none is over the size Relaybook
 * reads, no line is damaged, and the review lock is neither a link nor left behind.
 */
export function checkReviews(home: Home): Check {
  const fix = `Move the file named above out of ${home.reviews}; Relaybook starts a new log. A review's findings stay in the moved file.`;
  let names: string[];
  try {
    const st = lstatSync(home.reviews);
    if (!st.isDirectory())
      return {
        name: 'reviews',
        level: 'fail',
        detail: `${home.reviews} is a link or not a folder.`,
        fix: `Move ${home.reviews} aside; Relaybook creates a new one.`,
      };
    names = readdirSync(home.reviews);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return { name: 'reviews', level: 'ok', detail: 'No reviews yet.' };
    return {
      name: 'reviews',
      level: 'fail',
      detail: `${home.reviews} could not be read.`,
      fix: 'Check the folder permissions.',
    };
  }
  const problems: string[] = [];
  let level: Level = 'ok';
  let logs = 0;
  let damaged = 0;
  for (const name of names.filter((n) => n.endsWith('.jsonl')).sort()) {
    logs++;
    const file = path.join(home.reviews, name);
    try {
      const st = lstatSync(file);
      if (!st.isFile()) {
        problems.push(`${name} is a link or not a plain file`);
        level = 'fail';
      } else if (st.size > REVIEW_LIMITS.logBytes) {
        problems.push(
          `${name} is over ${String(REVIEW_LIMITS.logBytes / 1_048_576)} MiB, more than Relaybook reads`,
        );
        level = 'fail';
      } else {
        const bad = readReviewLog(file, null).bad;
        if (bad > 0) {
          damaged += bad;
          problems.push(`${name} has ${String(bad)} line(s) that can't be read`);
          if (level === 'ok') level = 'warn';
        }
      }
    } catch {
      problems.push(`${name} could not be read`);
      level = 'fail';
    }
  }
  try {
    const st = lstatSync(home.reviewLock);
    if (st.isSymbolicLink() || !st.isFile()) {
      problems.push('the review lock is a link or not a plain file');
      level = 'fail';
    } else if (lockState(home.reviewLock) === 'stale') {
      problems.push(
        'a writer stopped without releasing the review lock (the next write takes it over)',
      );
      if (level === 'ok') level = 'warn';
    }
  } catch {
    // No lock file: nothing is writing.
  }
  if (problems.length === 0)
    return {
      name: 'reviews',
      level: 'ok',
      detail: logs === 0 ? 'No reviews yet.' : `${String(logs)} review log(s), all readable.`,
    };
  return {
    name: 'reviews',
    level,
    detail: `${problems.join('; ')}${damaged > 0 ? '. Damaged lines are skipped, the rest is read.' : '.'}`,
    fix,
  };
}

export function checkJournal(home: Home): Check {
  let files = 0;
  let bad = 0;
  for (const j of listJournal(home.journal)) {
    files++;
    bad += readJournalFile(j.file).bad;
  }
  if (bad === 0)
    return {
      name: 'journal',
      level: 'ok',
      detail: `${String(files)} session file(s), all readable.`,
    };
  return {
    name: 'journal',
    level: 'warn',
    detail: `${String(bad)} journal line(s) can't be read; usually a write cut short by a crash.`,
    fix: 'Nothing to do: unreadable lines are skipped, and the rest of each file is kept.',
  };
}

export function checkCursors(home: Home, sources: readonly string[]): Check {
  if (!existsSync(home.cursors))
    return { name: 'cursors', level: 'ok', detail: 'No source read yet.' };
  const cursors = loadCursors(home.cursors);
  const known = new Set(sources.map(cursorKey));
  const total = Object.keys(cursors).length;
  const stale = Object.keys(cursors).filter((k) => !known.has(k)).length;
  return {
    name: 'cursors',
    level: 'ok',
    detail:
      stale === 0
        ? `${String(total)} source file(s) tracked.`
        : `${String(total)} source file(s) tracked; ${String(stale)} no longer exist.`,
  };
}

/** The index: present, at this schema, finished by its last writer, level with the journal. */
export function checkIndex(home: Home): Check {
  if (!existsSync(home.index))
    return {
      name: 'index',
      level: 'warn',
      detail: 'There is no index yet.',
      fix: 'Run `relaybook sync`.',
    };
  let store: Store;
  try {
    store = Store.open(home.index, { readOnly: true });
  } catch (err) {
    if (err instanceof StoreError)
      return { name: 'index', level: 'fail', detail: err.message, fix: err.fix };
    return {
      name: 'index',
      level: 'fail',
      detail: 'The index could not be opened.',
      fix: 'Run `relaybook rebuild`.',
    };
  }
  try {
    const behind: string[] = [];
    const rows = store.db.prepare('SELECT tool, name, bytes FROM journal_files').all();
    const indexed = new Map(
      rows.map((r) => [`${String(r['tool'])}/${String(r['name'])}`, Number(r['bytes'])]),
    );
    const present = new Set<string>();
    for (const j of listJournal(home.journal)) {
      const k = `${j.tool}/${path.basename(j.file)}`;
      let size = 0;
      try {
        size = statSync(j.file).size;
      } catch {
        continue;
      }
      present.add(k);
      if ((indexed.get(k) ?? 0) < size) behind.push(k);
    }
    const gone = [...indexed.keys()].filter((k) => !present.has(k)).length;
    const unclean = store.getMeta(META_CLEAN) !== '1';
    const s = store.stats();
    if (unclean || gone > 0) {
      const why = [
        unclean ? 'the last writer stopped before it finished' : null,
        gone > 0 ? `it holds ${String(gone)} session(s) whose journal file is gone` : null,
      ].filter((w) => w !== null);
      return {
        name: 'index',
        level: 'warn',
        detail: `Schema ${String(s.schema)}; ${why.join(', and ')}.`,
        fix: 'Run `relaybook rebuild`.',
      };
    }
    if (behind.length > 0)
      return {
        name: 'index',
        level: 'warn',
        detail: `Schema ${String(SCHEMA_VERSION)}; ${String(behind.length)} journal file(s) aren't fully indexed.`,
        fix: 'Run `relaybook sync`; it catches the index up.',
      };
    return {
      name: 'index',
      level: 'ok',
      detail: `Schema ${String(s.schema)}, ${String(s.sessions)} session(s), level with the journal.`,
    };
  } finally {
    store.close();
  }
}

export function runDoctor(ctx: Context, platform: NodeJS.Platform = process.platform): Output {
  const home = ctx.home;
  const checks: Check[] = [checkNode(), checkSqlite()];
  if (!existsSync(home.root)) {
    checks.push({
      name: 'data folder',
      level: 'ok',
      detail: `${home.root} doesn't exist yet; the first sync creates it.`,
    });
  } else {
    checks.push(platform === 'win32' ? checkAcl(home.root) : checkModes(home.root));
    checks.push(checkLock(home), checkReviews(home), checkJournal(home));
    let sources: string[] = [];
    try {
      sources = ctx.adapters().flatMap((a) => a.discover().map((f) => f.path));
    } catch {
      // Discovery problems show up in sync.
    }
    checks.push(checkCursors(home, sources), checkIndex(home));
    checks.push(
      checkSpool(home, ctx.io.now()),
      checkHookLog(home, ctx.io.now()),
      checkRestores(home),
    );
  }
  // Which tools are connected in the folder doctor was run from: only Relaybook's own entries are read.
  const project = ctx.projects.resolve(ctx.io.cwd).root ?? canonicalPath(ctx.io.cwd);
  for (const tool of CONNECT_TOOLS) checks.push(checkConnection(tool, project));
  checks.push(checkRules(ctx), checkRulesWrites(home));
  // Some detail lines quote a project file or a record on disk. Mask and clean them all, for
  // the text and for --json, whichever check wrote them.
  const clean = (v: string): string => printable(ctx.masker.mask(v));
  const shown = checks.map((c): Check => ({
    ...c,
    name: clean(c.name),
    detail: clean(c.detail),
    ...(c.fix === undefined ? {} : { fix: clean(c.fix) }),
  }));
  const s = styleFor(ctx.io);
  const mark = { ok: s.green('ok  '), warn: s.yellow('warn'), fail: s.red('FAIL') };
  const text: string[] = [];
  for (const c of shown) {
    text.push(`${mark[c.level]} ${c.name}: ${c.detail}`);
    if (c.fix !== undefined) text.push(`     Fix: ${c.fix}`);
  }
  const failed = shown.some((c) => c.level === 'fail');
  return {
    json: { ok: !failed, home: home.root, checks: shown },
    text,
    exit: failed ? EXIT.problems : EXIT.ok,
  };
}
