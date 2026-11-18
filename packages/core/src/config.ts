// config.json: settings, with a schema version, checked on every load.

import { readFileSync } from 'node:fs';
import { errorCode, writeFileAtomic } from './fsutil.ts';
import type { Tool } from './events.ts';
import { isTool } from './events.ts';
import { patternRisk } from './mask/pattern.ts';

export const CONFIG_SCHEMA = 1;

export interface UserMaskRule {
  id: string;
  /** A JavaScript regular expression source, applied with the `g` flag. */
  pattern: string;
}

export interface Config {
  schema: 1;
  mask: {
    /** Extra patterns to mask. */
    rules: UserMaskRule[];
    /** Exact strings that are never masked, such as a known test token. */
    allow: string[];
  };
  log: {
    /** Size at which the log rotates. */
    maxBytes: number;
    /** Rotated files kept. */
    keep: number;
  };
  /**
   * Per tool. A tool that isn't listed is read when its folder exists. The section is
   * optional, so a file with it still has schema 1 and older releases skip it.
   */
  tools: Partial<Record<Tool, { enabled: boolean }>>;
  /** Optional section, like `tools`: a file without it has the defaults. */
  handoff: {
    /**
     * Two earlier sessions whose last activity is within this many minutes of each other
     * are both plausible sources, so no packet is chosen between them. 0 turns the check
     * off (a session that may still be active still stops an automatic choice).
     */
    ambiguityMinutes: number;
  };
}

export function defaultConfig(): Config {
  return {
    schema: 1,
    mask: { rules: [], allow: [] },
    log: { maxBytes: 1_048_576, keep: 3 },
    tools: {},
    handoff: { ambiguityMinutes: 15 },
  };
}

export class ConfigError extends Error {
  readonly fix: string;
  constructor(message: string, fix: string) {
    super(message);
    this.name = 'ConfigError';
    this.fix = fix;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const RULE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

function bad(file: string, what: string): ConfigError {
  return new ConfigError(
    `${file}: ${what}`,
    `Fix ${file} by hand, or delete it to go back to the defaults.`,
  );
}

/**
 * Checks a parsed config.json and fills in defaults for missing sections. Unknown keys
 * are ignored, so an older Relaybook can read a newer file's known parts; a newer
 * schema number is refused.
 */
export function parseConfig(value: unknown, file = 'config.json'): Config {
  const config = defaultConfig();
  if (!isObject(value)) throw bad(file, 'expected a JSON object');
  const schema = value['schema'];
  if (schema !== CONFIG_SCHEMA) {
    if (typeof schema === 'number' && schema > CONFIG_SCHEMA) {
      throw new ConfigError(
        `${file} uses schema ${String(schema)}, written by a newer Relaybook`,
        'Update Relaybook, or delete the file to go back to the defaults.',
      );
    }
    throw bad(file, `"schema" must be ${String(CONFIG_SCHEMA)}`);
  }

  const mask = value['mask'];
  if (mask !== undefined) {
    if (!isObject(mask)) throw bad(file, '"mask" must be an object');
    const rules = mask['rules'];
    if (rules !== undefined) {
      if (!Array.isArray(rules)) throw bad(file, '"mask.rules" must be an array');
      const seen = new Set<string>();
      config.mask.rules = rules.map((r: unknown, i) => {
        const where = `mask.rules[${String(i)}]`;
        if (!isObject(r)) throw bad(file, `${where} must be an object`);
        const { id, pattern } = r;
        if (typeof id !== 'string' || !RULE_ID.test(id)) {
          throw bad(file, `${where}.id must be lower-case letters, digits and dashes`);
        }
        if (seen.has(id)) throw bad(file, `${where}.id "${id}" is used twice`);
        seen.add(id);
        if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 500) {
          throw bad(file, `${where}.pattern must be a non-empty string of at most 500 characters`);
        }
        try {
          new RegExp(pattern, 'g');
        } catch {
          throw bad(file, `${where}.pattern is not a valid regular expression`);
        }
        const risk = patternRisk(pattern);
        if (risk !== null) throw bad(file, `${where}.pattern could be slow: ${risk}`);
        return { id, pattern };
      });
    }
    const allow = mask['allow'];
    if (allow !== undefined) {
      if (
        !Array.isArray(allow) ||
        !allow.every((a): a is string => typeof a === 'string' && a.length > 0)
      ) {
        throw bad(file, '"mask.allow" must be an array of non-empty strings');
      }
      config.mask.allow = allow;
    }
  }

  const log = value['log'];
  if (log !== undefined) {
    if (!isObject(log)) throw bad(file, '"log" must be an object');
    const { maxBytes, keep } = log;
    if (maxBytes !== undefined) {
      if (!Number.isSafeInteger(maxBytes) || (maxBytes as number) < 4096) {
        throw bad(file, '"log.maxBytes" must be a whole number of at least 4096');
      }
      config.log.maxBytes = maxBytes as number;
    }
    if (keep !== undefined) {
      if (!Number.isSafeInteger(keep) || (keep as number) < 1 || (keep as number) > 20) {
        throw bad(file, '"log.keep" must be a whole number from 1 to 20');
      }
      config.log.keep = keep as number;
    }
  }
  const tools = value['tools'];
  if (tools !== undefined) {
    if (!isObject(tools)) throw bad(file, '"tools" must be an object');
    for (const [id, t] of Object.entries(tools)) {
      if (!isTool(id)) throw bad(file, `"tools.${id}" is not a tool Relaybook knows`);
      if (!isObject(t) || typeof t['enabled'] !== 'boolean')
        throw bad(file, `"tools.${id}" must be an object with "enabled": true or false`);
      config.tools[id] = { enabled: t['enabled'] };
    }
  }
  const handoff = value['handoff'];
  if (handoff !== undefined) {
    if (!isObject(handoff)) throw bad(file, '"handoff" must be an object');
    const minutes = handoff['ambiguityMinutes'];
    if (minutes !== undefined) {
      if (!Number.isSafeInteger(minutes) || (minutes as number) < 0 || (minutes as number) > 1440)
        throw bad(file, '"handoff.ambiguityMinutes" must be a whole number from 0 to 1440');
      config.handoff.ambiguityMinutes = minutes as number;
    }
  }
  return config;
}

/** Whether a tool is read: yes unless config.json turns it off. */
export function toolEnabled(config: Config, tool: Tool): boolean {
  return config.tools[tool]?.enabled !== false;
}

/** Reads config.json. A missing file gives the defaults. */
export function loadConfig(file: string): Config {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return defaultConfig();
    throw err;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's message quotes the file's text, so it isn't passed on.
    throw bad(file, 'not valid JSON');
  }
  return parseConfig(value, file);
}

export function saveConfig(file: string, config: Config): void {
  writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`);
}
