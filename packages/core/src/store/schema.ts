// The index schema, as numbered migrations. The index is a cache of the journal: a
// rebuild recreates it, so a migration only has to be correct, not reversible.
//
// Every table holds masked text only, because everything in it comes from the journal.

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const V1 = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

-- One row per session the index knows. Subagents name the session that started them.
CREATE TABLE sessions (
  tool TEXT NOT NULL,
  session TEXT NOT NULL,
  project TEXT,
  cwd TEXT,
  model TEXT,
  branch TEXT,
  parent TEXT,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  events INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tool, session)
) WITHOUT ROWID;
CREATE INDEX sessions_parent ON sessions (tool, parent) WHERE parent IS NOT NULL;

-- How much of each journal file the index holds, so a sync that stopped early can
-- catch up from the journal.
CREATE TABLE journal_files (
  tool TEXT NOT NULL,
  name TEXT NOT NULL,
  session TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (tool, name)
) WITHOUT ROWID;
CREATE INDEX journal_files_session ON journal_files (tool, session);

-- Every event. The payload is the event's own fields as JSON, minus the columns.
CREATE TABLE events (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  tool TEXT NOT NULL,
  session TEXT NOT NULL,
  project TEXT,
  at INTEGER NOT NULL,
  path TEXT,
  payload TEXT NOT NULL
);
CREATE INDEX events_session ON events (tool, session, seq);

-- A passage is what search returns: a prompt and everything up to the next prompt in
-- the same session (the reply, tool calls, edits, commands). Events before a session's
-- first prompt make a passage of their own.
CREATE TABLE passages (
  rowid INTEGER PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,
  tool TEXT NOT NULL,
  session TEXT NOT NULL,
  project TEXT,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  first_seq INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  body TEXT NOT NULL,
  files TEXT NOT NULL,
  tools INTEGER NOT NULL,
  commands INTEGER NOT NULL,
  tests INTEGER NOT NULL,
  failed INTEGER NOT NULL
);
CREATE INDEX passages_session ON passages (tool, session, first_seq);
CREATE INDEX passages_project ON passages (project, last_at);
CREATE INDEX passages_last ON passages (last_at);

CREATE VIRTUAL TABLE passages_fts USING fts5 (
  body,
  files,
  content = 'passages',
  content_rowid = 'rowid',
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE VIRTUAL TABLE passages_vocab USING fts5vocab (passages_fts, row);

CREATE TRIGGER passages_ai AFTER INSERT ON passages BEGIN
  INSERT INTO passages_fts (rowid, body, files) VALUES (new.rowid, new.body, new.files);
END;
CREATE TRIGGER passages_ad AFTER DELETE ON passages BEGIN
  INSERT INTO passages_fts (passages_fts, rowid, body, files)
    VALUES ('delete', old.rowid, old.body, old.files);
END;
CREATE TRIGGER passages_au AFTER UPDATE OF body, files ON passages BEGIN
  INSERT INTO passages_fts (passages_fts, rowid, body, files)
    VALUES ('delete', old.rowid, old.body, old.files);
  INSERT INTO passages_fts (rowid, body, files) VALUES (new.rowid, new.body, new.files);
END;

-- File edits by path key (case-folded where the file system is), for relay_file.
CREATE TABLE file_events (
  key TEXT NOT NULL,
  seq INTEGER NOT NULL REFERENCES events (seq) ON DELETE CASCADE,
  PRIMARY KEY (key, seq)
) WITHOUT ROWID;
CREATE INDEX file_events_seq ON file_events (seq);
`;

export const MIGRATIONS: readonly Migration[] = [{ version: 1, name: 'initial', sql: V1 }];

export const SCHEMA_VERSION = MIGRATIONS.length;
