// A generated, repeatable history for the benchmarks. Every word is made up from a
// seeded random source, so a run contains no real text and the same seed always
// gives the same bytes. Each session can be built on its own from (seed, index),
// which keeps memory flat while 10,000 sessions are written.

import { createHash } from 'node:crypto';
import type { RelayEvent } from '@relaybook/core';
import { eventId, keyedEventId } from '@relaybook/core';

export const DEFAULT_SEED = 20261117;
/** The newest session ends before this time; the oldest starts a year earlier. */
export const END = Date.UTC(2026, 10, 1);
const YEAR = 365 * 86_400_000;
export const PROJECTS = 40;
const VOCABULARY = 20_000;
const FILES_PER_PROJECT = 150;

export type Random = () => number;

export function mulberry32(seed: number): Random {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SYLLABLES = [
  'ka', 'lo', 'mi', 'ra', 'tu', 'ven', 'sol', 'dra', 'pel', 'quo', 'zan', 'fir', 'gex',
  'bri', 'nom', 'hal', 'yst', 'cor', 'wel', 'jum', 'ost', 'pra', 'lin', 'dex', 'mor',
]; // prettier-ignore

export interface Corpus {
  seed: number;
  words: readonly string[];
  projects: readonly string[];
  /** Per project: the files sessions edit. */
  files: readonly (readonly string[])[];
}

export function corpus(seed = DEFAULT_SEED): Corpus {
  const random = mulberry32(seed);
  const words = new Set<string>();
  while (words.size < VOCABULARY) {
    const n = 1 + Math.floor(random() * 4);
    let w = '';
    for (let i = 0; i < n; i++) w += SYLLABLES[Math.floor(random() * SYLLABLES.length)] ?? 'ka';
    if (w.length >= 3) words.add(w);
  }
  const list = [...words];
  const projects = Array.from({ length: PROJECTS }, (_, i) =>
    createHash('sha1')
      .update(`bench-project-${String(seed)}-${String(i)}`)
      .digest('hex'),
  );
  const files = projects.map((_, p) => {
    const r = mulberry32(seed + 1_000 + p);
    return Array.from({ length: FILES_PER_PROJECT }, () => {
      const dir = list[Math.floor(r() * 200)] ?? 'src';
      const name = list[Math.floor(r() * list.length)] ?? 'file';
      return `/work/p${String(p)}/src/${dir}/${name}.ts`;
    });
  });
  return { seed, words: list, projects, files };
}

/** A skewed pick: a few words are common and most are rare, as in real text. */
export function word(c: Corpus, random: Random): string {
  return c.words[Math.floor(c.words.length * random() ** 3)] ?? 'ka';
}

function sentence(c: Corpus, random: Random, min: number, max: number): string {
  const n = min + Math.floor(random() * (max - min + 1));
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const roll = random();
    if (roll < 0.01) out.push(`E${String(1000 + Math.floor(random() * 9000))}`);
    else out.push(word(c, random));
  }
  return out.join(' ');
}

/** The session id for an index, shaped like a UUID. */
export function sessionId(seed: number, index: number): string {
  const h = createHash('sha256')
    .update(`bench-session-${String(seed)}-${String(index)}`)
    .digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const TEST_RUNNERS = ['npx vitest run', 'npm test --', 'node --test'];

/**
 * One session's events, about `count` of them: a start, then turns of a prompt, a
 * reply, a few tool calls with their edits and commands, and token usage.
 */
export function sessionEvents(c: Corpus, index: number, count: number): RelayEvent[] {
  const random = mulberry32(c.seed * 31 + index);
  const session = sessionId(c.seed, index);
  const p = index % c.projects.length;
  const project = c.projects[p] ?? null;
  const files = c.files[p] ?? [];
  const start = END - YEAR + Math.floor(random() * (YEAR - 8 * 3_600_000));
  const out: RelayEvent[] = [];
  let at = start;
  const base = () => {
    at += 1_000 + Math.floor(random() * 30_000);
    return {
      v: 1 as const,
      id: eventId('claude-code', session, out.length * 100, 0),
      session,
      tool: 'claude-code' as const,
      project,
      at,
      maskVersion: 1,
    };
  };
  out.push({
    ...base(),
    kind: 'session.start',
    cwd: `/work/p${String(p)}`,
    model: 'bench-model',
    branch: random() < 0.7 ? 'main' : `feature/${word(c, random)}`,
    parent: null,
  });
  let turn = 0;
  while (out.length < count) {
    out.push({ ...base(), kind: 'prompt', text: sentence(c, random, 8, 40) });
    const calls = 1 + Math.floor(random() * 4);
    for (let k = 0; k < calls && out.length < count; k++) {
      const file = files[Math.floor(random() * files.length)] ?? '/work/x.ts';
      const roll = random();
      if (roll < 0.45) {
        out.push({ ...base(), kind: 'tool.call', name: 'Edit', summary: `edit ${file}` });
        out.push({ ...base(), kind: 'file.edit', path: file, op: 'edit', reverted: false });
      } else if (roll < 0.75) {
        const isTest = random() < 0.6;
        const runner = TEST_RUNNERS[Math.floor(random() * TEST_RUNNERS.length)] ?? 'npm test --';
        const cmd = isTest ? `${runner} ${file}` : `git diff -- ${file}`;
        const failed = isTest && random() < 0.25;
        out.push({
          ...base(),
          kind: 'tool.call',
          name: 'Bash',
          summary: `${cmd}${failed ? ' (failed)' : ''}`,
        });
        out.push({ ...base(), kind: 'command', cmd, exit: failed ? 1 : null, isTest });
      } else {
        out.push({ ...base(), kind: 'tool.call', name: 'Read', summary: `read ${file}` });
      }
    }
    out.push({ ...base(), kind: 'reply', text: sentence(c, random, 20, 120) });
    out.push({
      ...base(),
      id: keyedEventId('claude-code', session, `msg-${String(turn)}`),
      kind: 'usage',
      inputTokens: 1_000 + Math.floor(random() * 50_000),
      outputTokens: 100 + Math.floor(random() * 4_000),
      costUsd: null,
    });
    turn++;
  }
  return out.slice(0, count);
}

/**
 * A Claude Code transcript for one new session, in the record shapes the adapter
 * reads (see packages/adapters/src/claude-code/VERIFIED.md), with `turns` turns.
 */
export function claudeTranscript(c: Corpus, session: string, cwd: string, turns: number): string {
  const random = mulberry32(c.seed + 77);
  let at = END + 86_400_000;
  const lines: unknown[] = [];
  const stamp = () => new Date((at += 2_000)).toISOString();
  const common = { cwd, sessionId: session, version: '2.1.318', gitBranch: 'main' };
  for (let t = 0; t < turns; t++) {
    lines.push({
      type: 'user',
      message: { role: 'user', content: sentence(c, random, 8, 40) },
      timestamp: stamp(),
      ...common,
    });
    const file = `${cwd}/src/${word(c, random)}.ts`;
    const useId = `toolu_bench_${String(t)}`;
    lines.push({
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'bench-model',
        id: `msg_bench_${String(t)}`,
        content: [{ type: 'tool_use', id: useId, name: 'Edit', input: { file_path: file } }],
        usage: { input_tokens: 10, output_tokens: 20 },
      },
      timestamp: stamp(),
      ...common,
    });
    lines.push({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: useId, content: 'ok' }],
      },
      toolUseResult: { filePath: file, type: 'update' },
      timestamp: stamp(),
      ...common,
    });
    lines.push({
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'bench-model',
        id: `msg_bench_${String(t)}_r`,
        content: [{ type: 'text', text: sentence(c, random, 20, 120) }],
        usage: { input_tokens: 10, output_tokens: 20 },
      },
      timestamp: stamp(),
      ...common,
    });
  }
  return lines.map((l) => `${JSON.stringify(l)}\n`).join('');
}

export interface BenchQuery {
  text: string;
  /** Null searches every project. */
  project: string | null;
}

/**
 * The fixed query set: common and rare single words, two and three word queries,
 * file names, error codes and a word no record has. Half search one project.
 */
export function queries(c: Corpus): BenchQuery[] {
  const random = mulberry32(c.seed + 99);
  const common = (): string => c.words[Math.floor(random() * 50)] ?? 'ka';
  const rare = (): string => c.words[5_000 + Math.floor(random() * 10_000)] ?? 'ka';
  const texts: string[] = [];
  for (let i = 0; i < 10; i++) texts.push(common());
  for (let i = 0; i < 10; i++) texts.push(rare());
  for (let i = 0; i < 10; i++) texts.push(`${common()} ${rare()}`);
  for (let i = 0; i < 10; i++) texts.push(`${rare()} ${common()} ${rare()}`);
  for (let i = 0; i < 10; i++) {
    const files = c.files[i % c.files.length] ?? [];
    const f = files[Math.floor(random() * files.length)] ?? 'x.ts';
    texts.push(f.slice(f.lastIndexOf('/') + 1));
  }
  for (let i = 0; i < 5; i++)
    texts.push(`E${String(1000 + Math.floor(random() * 9000))} ${common()}`);
  for (let i = 0; i < 5; i++) texts.push(`zzqxv ${common()}`);
  return texts.flatMap((text, i) => [
    { text, project: null },
    { text, project: c.projects[i % c.projects.length] ?? null },
  ]);
}
