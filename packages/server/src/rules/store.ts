/**
 * The compile rules in force: a text for the model and a machine config for the server.
 *
 * They live in the database, not in the skill installed on each agent's machine. If every
 * agent carried its own copy, different skill versions would compile by different rules,
 * and one rule change would need everybody to reinstall. Every wiki revision records the
 * rules version it was written under, and a submission prepared under an older version is
 * refused (`rules_changed`).
 */
import { createHash } from 'node:crypto';

import { canonicalJson, type RulesConfig } from '@llmwiki/contracts';

import { recordAudit } from '../audit.ts';
import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import {
  DEFAULT_RULES_CONFIG,
  DEFAULT_RULES_LANGUAGE,
  DEFAULT_RULES_VERSION,
  RULES_LANGUAGES,
  defaultRulesText,
  type RulesLanguage,
} from './defaults.ts';

export interface Rules {
  version: string;
  text: string;
  config: RulesConfig;
  /** `builtin`: the rules shipped with the server. `custom`: installed by the administrator. */
  origin: 'builtin' | 'custom';
  /** Language of the built-in text in use; null for custom rules. */
  language: RulesLanguage | null;
}

const KEYS = {
  version: 'rules_version',
  text: 'rules_text',
  config: 'rules_config',
  origin: 'rules_origin',
  language: 'rules_language',
  /** Every version this database has ever used, with a digest of its content. */
  seen: 'rules_seen',
} as const;

function contentDigest(rules: Pick<Rules, 'text' | 'config'>): string {
  return createHash('sha256').update(canonicalJson({ text: rules.text, config: rules.config }), 'utf8').digest('hex');
}

function builtin(language: RulesLanguage = DEFAULT_RULES_LANGUAGE): Rules {
  return {
    version: DEFAULT_RULES_VERSION,
    text: defaultRulesText(language),
    config: DEFAULT_RULES_CONFIG,
    origin: 'builtin',
    language,
  };
}

function asLanguage(value: string | undefined): RulesLanguage {
  return RULES_LANGUAGES.includes(value as RulesLanguage) ? (value as RulesLanguage) : DEFAULT_RULES_LANGUAGE;
}

function readMeta(db: Db): Map<string, string> {
  const rows = db.all<{ key: string; value: string }>(`SELECT key, value FROM meta WHERE key LIKE 'rules_%'`);
  return new Map(rows.map((row) => [row.key, row.value]));
}

function writeRules(db: Db, rules: Rules): void {
  const put = (key: string, value: string): void => {
    db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [
      key,
      value,
    ]);
  };
  put(KEYS.version, rules.version);
  put(KEYS.text, rules.text);
  put(KEYS.config, JSON.stringify(rules.config));
  put(KEYS.origin, rules.origin);
  put(KEYS.language, rules.language ?? '');
  const seen = seenVersions(db);
  seen[rules.version] = contentDigest(rules);
  put(KEYS.seen, JSON.stringify(seen));
}

function seenVersions(db: Db): Record<string, string> {
  const row = db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', [KEYS.seen]);
  return row ? (JSON.parse(row.value) as Record<string, string>) : {};
}

type Plain = Record<string, unknown>;

function isPlain(value: unknown): value is Plain {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const FREE_FORM = new Set(['evidence.values', 'relations.types']);

/**
 * Settings a stored config does not have, taken from the defaults: rules an administrator
 * installed under an older server know nothing of the settings added since.
 */
function withDefaults(stored: unknown, defaults: unknown, path: string): unknown {
  if (stored === undefined) return defaults;
  if (!isPlain(stored) || !isPlain(defaults) || FREE_FORM.has(path)) return stored;
  const merged: Plain = { ...stored };
  for (const [key, value] of Object.entries(defaults)) {
    merged[key] = withDefaults(stored[key], value, path === '' ? key : `${path}.${key}`);
  }
  return merged;
}

/** The rules in force. A database that never stored any uses the built-in ones. */
export function loadRules(db: Db): Rules {
  const meta = readMeta(db);
  const version = meta.get(KEYS.version);
  const text = meta.get(KEYS.text);
  const config = meta.get(KEYS.config);
  if (version === undefined || text === undefined || config === undefined) return builtin();
  const origin = meta.get(KEYS.origin) === 'custom' ? 'custom' : 'builtin';
  return {
    version,
    text,
    config: withDefaults(JSON.parse(config), DEFAULT_RULES_CONFIG, '') as RulesConfig,
    origin,
    language: origin === 'custom' ? null : asLanguage(meta.get(KEYS.language)),
  };
}

/**
 * Called at start-up. Stores the built-in rules in a new database, and replaces built-in
 * rules of an older build with this build's. Rules the administrator installed are kept.
 */
export function ensureRules(db: Db, clock: Clock): Rules {
  return db.write(() => {
    const meta = readMeta(db);
    const shipped = builtin(asLanguage(meta.get(KEYS.language)));
    const stored = meta.get(KEYS.version);
    if (stored === undefined) {
      writeRules(db, shipped);
      return shipped;
    }
    const sameConfig = (): boolean => {
      try {
        return canonicalJson(JSON.parse(meta.get(KEYS.config) ?? 'null')) === canonicalJson(shipped.config);
      } catch {
        return false;
      }
    };
    if (meta.get(KEYS.origin) !== 'custom' && (stored !== shipped.version || meta.get(KEYS.text) !== shipped.text || !sameConfig())) {
      writeRules(db, shipped);
      recordAudit(db, clock, {
        actor: { kind: 'system' },
        action: 'rules.upgrade',
        targetKind: 'rules',
        targetId: shipped.version,
        detail: { from: stored },
      });
      return shipped;
    }
    return loadRules(db);
  });
}

const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_RULES_TEXT_BYTES = 256 * 1024;

/**
 * Overlays an administrator's partial config on the defaults. A key the defaults do not
 * have is a mistake (most likely a typo), and so is a value of a different kind; silently
 * ignoring either would leave a threshold the administrator believes they changed.
 */
function overlay(base: unknown, patch: unknown, path: string): unknown {
  if (!isPlain(base)) {
    const sameKind = Array.isArray(base) ? Array.isArray(patch) : typeof base === typeof patch && patch !== null;
    if (!sameKind) throw new ApiError('invalid_request', `Rules config: "${path}" has the wrong type`);
    return patch;
  }
  if (!isPlain(patch)) throw new ApiError('invalid_request', `Rules config: "${path}" must be an object`);
  // Free-form maps: their keys are the administrator's to choose.
  if (FREE_FORM.has(path)) {
    for (const [value, labels] of Object.entries(patch)) {
      if (!isPlain(labels) || typeof labels['zh'] !== 'string' || typeof labels['en'] !== 'string') {
        throw new ApiError('invalid_request', `Rules config: "${path}.${value}" needs "zh" and "en" labels`);
      }
    }
    return patch;
  }
  const merged: Plain = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in base)) throw new ApiError('invalid_request', `Rules config: unknown setting "${path === '' ? key : `${path}.${key}`}"`);
    merged[key] = overlay(base[key], value, path === '' ? key : `${path}.${key}`);
  }
  return merged;
}

export interface ReplaceRulesInput {
  version: string;
  text: string;
  /** Settings to change; everything else keeps the built-in value. */
  config?: unknown;
}

/**
 * Installs the administrator's rules. The version must be new whenever the content changes,
 * because the version is how a submission prepared under the old rules is recognised.
 */
export function replaceRules(db: Db, clock: Clock, input: ReplaceRulesInput): Rules {
  if (!VERSION_PATTERN.test(input.version)) {
    throw new ApiError('invalid_request', 'The rules version must be 1 to 64 letters, digits, ".", "_" or "-"');
  }
  if (input.version.startsWith('default-')) {
    throw new ApiError('invalid_request', 'Versions starting with "default-" are reserved for the built-in rules');
  }
  if (input.text.trim() === '') throw new ApiError('invalid_request', 'The rules text must not be empty');
  if (Buffer.byteLength(input.text, 'utf8') > MAX_RULES_TEXT_BYTES) {
    throw new ApiError('payload_too_large', `The rules text must be at most ${MAX_RULES_TEXT_BYTES} bytes`);
  }
  const { rulesVersion: _ignored, ...patch } = isPlain(input.config) ? input.config : {};
  if (input.config !== undefined && !isPlain(input.config)) {
    throw new ApiError('invalid_request', 'The rules config must be a JSON object');
  }
  const config = { ...(overlay(DEFAULT_RULES_CONFIG, patch, '') as RulesConfig), rulesVersion: input.version };
  if (config.types.length === 0) throw new ApiError('invalid_request', 'Rules config: "types" must not be empty');
  const unknownSymmetric = config.relations.symmetric.find((type) => !(type in config.relations.types));
  if (unknownSymmetric !== undefined) {
    throw new ApiError('invalid_request', `Rules config: "relations.symmetric" names "${unknownSymmetric}", which is not in "relations.types"`);
  }
  const next: Rules = { version: input.version, text: input.text, config, origin: 'custom', language: null };

  return db.write(() => {
    const current = loadRules(db);
    // A version names one content for the life of the database: wiki revisions record it, and
    // a context fetched under it must never be accepted under different rules of the same name.
    const digest = contentDigest(next);
    const known = seenVersions(db)[next.version] ?? (current.version === next.version ? contentDigest(current) : undefined);
    if (known !== undefined && known !== digest) {
      throw new ApiError('conflict', `Rules version "${next.version}" was already used for different content; choose a new version`);
    }
    if (current.version === next.version) return current;
    writeRules(db, next);
    recordAudit(db, clock, {
      actor: { kind: 'admin' },
      action: 'rules.replace',
      targetKind: 'rules',
      targetId: next.version,
      detail: { from: current.version },
    });
    return next;
  });
}

/**
 * Goes back to the rules shipped with the server, in the given language. The two languages
 * share a version, so switching between them does not invalidate contexts already fetched.
 */
export function resetRules(db: Db, clock: Clock, language?: RulesLanguage): Rules {
  return db.write(() => {
    const current = loadRules(db);
    const shipped = builtin(language ?? current.language ?? DEFAULT_RULES_LANGUAGE);
    if (current.origin === 'builtin' && current.version === shipped.version && current.text === shipped.text) return current;
    writeRules(db, shipped);
    recordAudit(db, clock, {
      actor: { kind: 'admin' },
      action: 'rules.reset',
      targetKind: 'rules',
      targetId: shipped.version,
      detail: { from: current.version, language: shipped.language },
    });
    return shipped;
  });
}
