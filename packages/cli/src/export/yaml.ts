/**
 * The YAML an export writes, and no more of YAML than that: one block mapping whose values
 * are strings, whole numbers, and block sequences of strings or of flat mappings.
 *
 * Every string is a double-quoted scalar on a single line. Left plain, a title could be read
 * as a number, a date, `null`, a comment, a sequence item or a nested mapping, depending on
 * its text and on the version of YAML the reader implements; quoted, it is a string to every
 * reader. Only escapes that YAML shares with JSON are used, so each scalar is a JSON string
 * as well.
 */
export type YamlScalar = string | number;
export type YamlItem = YamlScalar | Readonly<Record<string, YamlScalar>>;
export type YamlMapping = Readonly<Record<string, YamlScalar | readonly YamlItem[]>>;

/**
 * What cannot stand for itself between double quotes: the quote and the backslash, characters
 * outside YAML's printable set (C0 and C1 controls, DEL, U+FFFE, U+FFFF, a surrogate without
 * its pair), the byte-order mark, and the characters YAML 1.1 treats as line breaks (U+0085,
 * U+2028, U+2029), which a reader would otherwise fold into a space.
 */
const ESCAPED = /["\\\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff\ufeff\ufffe\uffff]/gu;

const SHORT_ESCAPES: Readonly<Record<string, string>> = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t' };

const PLAIN_KEY = /^[A-Za-z][A-Za-z0-9]*$/;
/** Plain words that YAML 1.1 reads as a boolean or as nothing. */
const RETYPED_KEY = /^(?:y|n|yes|no|on|off|true|false|null)$/i;

function escapeChar(char: string): string {
  return SHORT_ESCAPES[char] ?? `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
}

/** A string as a double-quoted YAML scalar; a line break in it becomes `\n`, so the scalar never spans lines. */
export function yamlString(text: string): string {
  return `"${text.replace(ESCAPED, escapeChar)}"`;
}

function scalar(value: YamlScalar): string {
  if (typeof value === 'string') return yamlString(value);
  if (!Number.isSafeInteger(value)) throw new TypeError(`only whole numbers are written as YAML, not ${value}`);
  return String(value);
}

function keyOf(key: string): string {
  return PLAIN_KEY.test(key) && !RETYPED_KEY.test(key) ? key : yamlString(key);
}

function entry(key: string, value: YamlScalar): string {
  return `${keyOf(key)}: ${scalar(value)}`;
}

function sequenceItem(item: YamlItem): string[] {
  if (typeof item !== 'object') return [`  - ${scalar(item)}`];
  const fields = Object.entries(item).map(([key, value]) => entry(key, value));
  const [first, ...rest] = fields;
  return first === undefined ? ['  - {}'] : [`  - ${first}`, ...rest.map((field) => `    ${field}`)];
}

/** The mapping as YAML text, one key per line in the order given, ending with a line break. */
export function toYaml(mapping: YamlMapping): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(mapping)) {
    if (typeof value === 'string' || typeof value === 'number') lines.push(entry(key, value));
    else if (value.length === 0) lines.push(`${keyOf(key)}: []`);
    else lines.push(`${keyOf(key)}:`, ...value.flatMap(sequenceItem));
  }
  return lines.map((line) => `${line}\n`).join('');
}

/**
 * A Markdown file with YAML front matter. No line of the block can be `---`: every line
 * starts with a key or with the indentation of a sequence, so the first `---` after the
 * opening one closes the block and the body follows it unchanged, whatever it contains.
 */
export function withFrontMatter(mapping: YamlMapping, body: string): string {
  return `---\n${toYaml(mapping)}---\n${body}`;
}
