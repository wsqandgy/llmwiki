/**
 * A reader for exactly the YAML that `export` writes (`src/export/yaml.ts`) and nothing more,
 * to check that what was written reads back as what was meant. It shares no code with the
 * writer, and it is strict where a real parser would be forgiving: anything the writer has no
 * business producing is an error here.
 */
export type Scalar = string | number;
export type Item = Scalar | Record<string, Scalar>;
export type Mapping = Record<string, Scalar | Item[]>;

/** What may stand for itself inside a double-quoted scalar on one line, for every YAML reader. */
const LITERAL = /^[\t\u0020-\u007e\u00a0-\u2027\u202a-\ud7ff\ue000-\ufefe\uff00-\ufffd\u{10000}-\u{10ffff}]$/u;
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = { '"': '"', '\\': '\\', n: '\n', r: '\r', t: '\t' };

/** Reads a double-quoted scalar at the start of `text`; `rest` is what follows the closing quote. */
function takeQuoted(text: string): { value: string; rest: string } {
  if (!text.startsWith('"')) throw new Error(`expected a double-quoted scalar: ${text}`);
  let value = '';
  let at = 1;
  for (;;) {
    const code = text.codePointAt(at);
    if (code === undefined) throw new Error(`a scalar without its closing quote: ${text}`);
    const char = String.fromCodePoint(code);
    if (char === '"') return { value, rest: text.slice(at + 1) };
    if (char === '\\') {
      const next = text[at + 1] ?? '';
      const simple = SIMPLE_ESCAPES[next];
      if (simple !== undefined) {
        value += simple;
        at += 2;
      } else if (next === 'u' && /^[0-9A-F]{4}$/.test(text.slice(at + 2, at + 6))) {
        value += String.fromCharCode(Number.parseInt(text.slice(at + 2, at + 6), 16));
        at += 6;
      } else throw new Error(`an escape the writer does not use: \\${next}`);
    } else if (LITERAL.test(char)) {
      value += char;
      at += char.length;
    } else throw new Error(`a character that must be escaped: U+${char.codePointAt(0)!.toString(16)}`);
  }
}

function readScalar(text: string): Scalar {
  if (/^-?(0|[1-9]\d*)$/.test(text)) return Number(text);
  const { value, rest } = takeQuoted(text);
  if (rest !== '') throw new Error(`text after a scalar: ${rest}`);
  return value;
}

/** Splits `key: rest`; undefined when the line does not start with a key. */
function takeKey(line: string): { key: string; rest: string } | undefined {
  const plain = /^([A-Za-z][A-Za-z0-9]*):(.*)$/.exec(line);
  if (plain) return { key: plain[1]!, rest: plain[2]! };
  if (!line.startsWith('"')) return undefined;
  const { value, rest } = takeQuoted(line);
  return rest.startsWith(':') ? { key: value, rest: rest.slice(1) } : undefined;
}

function readField(line: string): [string, Scalar] {
  const field = takeKey(line);
  if (field === undefined || !field.rest.startsWith(' ')) throw new Error(`expected "key: value": ${line}`);
  return [field.key, readScalar(field.rest.slice(1))];
}

export function readYaml(text: string): Mapping {
  if (text !== '' && !text.endsWith('\n')) throw new Error('the last line is not terminated');
  const lines = text.split('\n').slice(0, -1);
  const mapping: Mapping = {};
  let items: Item[] | undefined;
  for (const line of lines) {
    if (line.startsWith('  - ')) {
      if (items === undefined) throw new Error(`a sequence item outside a sequence: ${line}`);
      const content = line.slice(4);
      if (content === '{}') items.push({});
      else if (takeKey(content) === undefined) items.push(readScalar(content));
      else items.push(Object.fromEntries([readField(content)]));
    } else if (line.startsWith('    ')) {
      const last = items?.[items.length - 1];
      if (typeof last !== 'object') throw new Error(`a field outside a mapping item: ${line}`);
      const [key, value] = readField(line.slice(4));
      if (key in last) throw new Error(`a key twice: ${key}`);
      last[key] = value;
    } else {
      const top = takeKey(line);
      if (top === undefined) throw new Error(`expected a key: ${line}`);
      if (top.key in mapping) throw new Error(`a key twice: ${top.key}`);
      if (items !== undefined && items.length === 0) throw new Error('a sequence without items');
      items = undefined;
      if (top.rest === '') mapping[top.key] = items = [];
      else if (top.rest === ' []') mapping[top.key] = [];
      else if (top.rest.startsWith(' ')) mapping[top.key] = readScalar(top.rest.slice(1));
      else throw new Error(`expected a space after the colon: ${line}`);
    }
  }
  if (items !== undefined && items.length === 0) throw new Error('a sequence without items');
  return mapping;
}

/** A file with front matter: the block between the first two `---` lines, and everything after. */
export function readFrontMatter(file: string): { meta: Mapping; body: string } {
  if (!file.startsWith('---\n')) throw new Error('the file does not start with front matter');
  const close = file.indexOf('\n---\n', 3);
  if (close === -1) throw new Error('the front matter is not closed');
  return { meta: readYaml(file.slice(4, close + 1)), body: file.slice(close + 5) };
}
