// What a tool adapter gives the sync: the transcript files it knows, and a parser that
// turns complete lines into events. Adapters never write anything; the sync masks,
// journals and indexes what they return.

import type { Line } from './cursors.ts';
import type { RelayEvent, Tool } from './events.ts';

export interface SourceFile {
  /** Absolute path of the transcript. */
  path: string;
  /** The session the file belongs to. */
  session: string;
  /** For a subagent transcript, the session that started it, known from where it lives. */
  parent: string | null;
  /** How the file is stored. Plain when left out. */
  encoding?: 'plain' | 'zstd';
}

export interface ParseContext {
  tool: Tool;
  session: string;
  parent: string | null;
  /** Byte offset of the first line, 0 when the file is read from the start. */
  startOffset: number;
  /** The project id for a working folder. */
  project: (cwd: string) => string | null;
  /** The file's mtime, and the time now, both in ms. */
  mtimeMs: number;
  now: number;
  /**
   * What the index already holds for this session, for a read that starts past the
   * file's first line: a parser whose records don't each carry the working folder takes
   * the project from here. Left out when the index has nothing.
   */
  known?: { project: string | null };
}

export interface ParseResult {
  /** Unmasked events, in the order of the lines they came from. */
  events: RelayEvent[];
  /**
   * The byte offset of the first line the parser wants to see again next time, or null
   * when every line was used. A tool call whose result isn't written yet is held back
   * this way, so the call and its outcome are read together.
   */
  holdFrom: number | null;
  /** Lines that aren't JSON or don't have the shape of a record. */
  bad: number;
  /** Records skipped on purpose (types the adapter doesn't read). */
  skipped: number;
  /** Records and content blocks of a type the adapter doesn't know. */
  unknown: number;
}

export interface Adapter {
  readonly tool: Tool;
  /** The transcript files, sorted. A missing source folder gives an empty list. */
  discover(): SourceFile[];
  /**
   * The source file of one top-level session, found without listing them all, for a
   * look at what a sync hasn't read yet. Null when it isn't there.
   */
  sessionFile?(session: string): SourceFile | null;
  /** Must not throw: bad input is counted, not raised. */
  parse(lines: readonly Line[], context: ParseContext): ParseResult;
}
