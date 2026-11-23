/**
 * File names of an export.
 *
 * The mapping from a source path or a slug to a file name is the same on every platform,
 * whatever system the export runs on: an export made on Linux has to unpack on Windows and
 * on macOS, and two exports of one space have to be laid out alike. A name is therefore made
 * safe for the least permissive file system in use, not for the current one:
 *
 * - `%XX` stands for each UTF-8 byte of a character that some file system refuses or reads as
 *   something else (`< > : " | ? * \ /` and control characters), and of `%` itself, so that
 *   decoding the escapes gives the original name back;
 * - the last character of a name that ends in a dot or a space is escaped in the same way,
 *   because Windows drops it; this covers `.` and `..` as well;
 * - so is the last character of a Windows device name: `CON`, `nul.txt`, `COM1.md`;
 * - a name longer than 255 UTF-8 bytes is cut, and `~` with a hash of the whole name follows;
 * - of the names in one directory that a case-insensitive or normalising file system takes
 *   for the same name, every one after the first gets `--2`, `--3`, ... before its extension.
 *
 * Nothing here relies on the server having refused a path. Whatever comes in, a name that
 * comes out cannot leave the directory it is written into.
 */
import { createHash } from 'node:crypto';

/** The longest name that ext4, APFS and NTFS all accept, in UTF-8 bytes. */
export const MAX_NAME_BYTES = 255;

const HASH_CHARS = 10;

// In Unicode mode the last range matches a surrogate only when it is not half of a pair.
const UNSAFE = /[<>:"|?*\\/%\u0000-\u001f\u007f-\u009f\ud800-\udfff]/gu;

/**
 * Opens a device on Windows instead of a file, in any directory and in any letter case. What
 * counts is the name up to the first dot, without trailing spaces: `nul.tar.gz` is `NUL` too.
 */
const DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]|CONIN\$|CONOUT\$)(?= *(?:\.|$))/i;

/** A short alphanumeric ending after a dot that is not the first character. */
const EXTENSION = /\.[A-Za-z0-9]{1,10}$/;

function utf8Length(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function utf8Bytes(char: string): Uint8Array {
  const code = char.codePointAt(0)!;
  // A surrogate on its own has no UTF-8 form. These are the three bytes it would have, which
  // keeps two such names apart where encoding them would turn both into U+FFFD.
  if (code >= 0xd800 && code <= 0xdfff) return Uint8Array.of(0xed, 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  return Buffer.from(char, 'utf8');
}

function percent(char: string): string {
  let escaped = '';
  for (const byte of utf8Bytes(char)) escaped += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  return escaped;
}

/** One path segment with everything escaped that is not safe as a name on every platform. */
export function escapeName(name: string): string {
  let escaped = name.replace(UNSAFE, percent);
  const last = escaped.slice(-1);
  if (last === '.' || last === ' ') escaped = `${escaped.slice(0, -1)}${percent(last)}`;
  return escaped.replace(DEVICE_NAME, (device) => `${device.slice(0, -1)}${percent(device.slice(-1))}`);
}

/** The longest prefix within `maxBytes` of UTF-8 that splits neither a character nor a `%XX` escape. */
function cut(text: string, maxBytes: number): string {
  let end = 0;
  let bytes = 0;
  for (const char of text) {
    bytes += utf8Length(char);
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return text.slice(0, end).replace(/%[0-9A-F]?$/, '');
}

function splitExtension(name: string): [stem: string, extension: string] {
  const at = name.search(EXTENSION);
  return at > 0 ? [name.slice(0, at), name.slice(at)] : [name, ''];
}

/**
 * The name one path segment is written under. An `ordinal` above 1 tells apart the second,
 * third, ... of several names that would otherwise be taken for the same one.
 */
export function safeName(original: string, kind: 'file' | 'directory', ordinal: number = 1): string {
  const escaped = escapeName(original);
  // The extension stays last, so that a renamed or shortened file still opens as what it is.
  const [stem, extension] = kind === 'file' ? splitExtension(escaped) : [escaped, ''];
  // Not `~2`: that is how Windows names the 8.3 alias of another file in the same directory.
  const tail = `${ordinal > 1 ? `--${ordinal}` : ''}${extension}`;
  if (utf8Length(stem) + utf8Length(tail) <= MAX_NAME_BYTES) return `${stem}${tail}`;
  const mark = `~${createHash('sha256').update(original, 'utf8').digest('hex').slice(0, HASH_CHARS)}`;
  return `${cut(stem, MAX_NAME_BYTES - utf8Length(mark) - utf8Length(tail))}${mark}${tail}`;
}

/**
 * Equal for two names that some file system takes for the same: NTFS and exFAT ignore letter
 * case, APFS and HFS+ ignore case and the Unicode normalisation form, ZFS can be set to ignore
 * compatibility forms. It is coarser than any one of them, which costs a suffix now and then
 * and never a file.
 */
export function collisionKey(name: string): string {
  return name.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFKC');
}

/** A source path as its segments. Only `/` separates: a backslash is part of a name, and escaped as one. */
export function sourceSegments(path: string): string[] {
  // Without the empty segments a leading slash does not make the path absolute.
  const segments = path.split('/').filter((segment) => segment !== '');
  // A path of nothing but slashes still has to become a file.
  return segments.length > 0 ? segments : ['_'];
}

export interface NamedItem {
  /** Unique among the items; decides between two items with exactly the same segments. */
  id: string;
  /** Original names from the top directory down to the file. Never empty. */
  segments: readonly string[];
}

interface Directory {
  directories: Map<string, Directory>;
  files: Array<{ name: string; id: string }>;
}

interface Member {
  kind: 'file' | 'directory';
  name: string;
  /** Empty for a directory: its original name is unique among its siblings. */
  id: string;
}

/** The order of the UTF-16 code units: the same on every machine, whatever its locale. */
export function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function newDirectory(): Directory {
  return { directories: new Map(), files: [] };
}

/** Gives every member of one directory a name that no other member can be taken for. */
function nameMembers(directory: Directory): Map<Member, string> {
  // The order decides which of several clashing names stays as it is. It is a property of the
  // names themselves: directories first, since renaming one moves every file below it.
  const members: Member[] = [
    ...[...directory.directories.keys()].sort(byCodeUnit).map((name): Member => ({ kind: 'directory', name, id: '' })),
    ...directory.files
      .map((file): Member => ({ kind: 'file', ...file }))
      .sort((a, b) => byCodeUnit(a.name, b.name) || byCodeUnit(a.id, b.id)),
  ];
  const names = new Map<Member, string>();
  const taken = new Set<string>();
  const claim = (member: Member, ordinal: number): boolean => {
    const name = safeName(member.name, member.kind, ordinal);
    const key = collisionKey(name);
    if (taken.has(key)) return false;
    taken.add(key);
    names.set(member, name);
    return true;
  };
  // Every name that can stay as it is takes its place before any suffix is handed out, so a
  // suffixed name never pushes aside a file that is really called that.
  const clashing: Member[] = [];
  for (const member of members) {
    if (!claim(member, 1)) clashing.push(member);
  }
  for (const member of clashing) {
    let ordinal = 2;
    while (!claim(member, ordinal)) ordinal += 1;
  }
  return names;
}

/**
 * Chooses the file of every item, as segments below a common root. The result depends on the
 * set of items alone, never on the order they are given in.
 */
export function planNames(items: readonly NamedItem[]): Map<string, string[]> {
  const root = newDirectory();
  for (const item of items) {
    let directory = root;
    for (const name of item.segments.slice(0, -1)) {
      let next = directory.directories.get(name);
      if (next === undefined) directory.directories.set(name, (next = newDirectory()));
      directory = next;
    }
    directory.files.push({ name: item.segments[item.segments.length - 1]!, id: item.id });
  }

  const plan = new Map<string, string[]>();
  const walk = (directory: Directory, above: readonly string[]): void => {
    for (const [member, name] of nameMembers(directory)) {
      if (member.kind === 'file') plan.set(member.id, [...above, name]);
      else walk(directory.directories.get(member.name)!, [...above, name]);
    }
  };
  walk(root, []);
  return plan;
}
