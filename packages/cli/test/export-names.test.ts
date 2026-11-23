import assert from 'node:assert/strict';
import { posix, win32 } from 'node:path';
import { describe, it } from 'node:test';

import { MAX_NAME_BYTES, collisionKey, escapeName, planNames, safeName, sourceSegments } from '../src/export/names.ts';

const NUL = String.fromCharCode(0);
const LONE_SURROGATE = String.fromCharCode(0xd800);
const CAFE_NFC = 'café'.normalize('NFC');
const CAFE_NFD = 'café'.normalize('NFD');

function bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Undoes `escapeName`: a run of `%XX` is the UTF-8 form of what it stands for. */
function unescapeName(name: string): string {
  return name.replace(/(?:%[0-9A-F]{2})+/g, (run) => Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8'));
}

/** Fails for a name that Windows, the strictest of the three platforms, refuses or silently changes. */
function assertPortable(name: string): void {
  assert.notEqual(name, '');
  assert.doesNotMatch(name, /[<>:"|?*\\/]/, name);
  assert.ok(![...name].some((char) => char < ' ' || char === String.fromCharCode(0x7f)), `control character in ${JSON.stringify(name)}`);
  assert.doesNotMatch(name, /[. ]$/, name);
  assert.doesNotMatch(name, /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])( *\..*)?$/i, name);
  assert.ok(bytes(name) <= MAX_NAME_BYTES, `${bytes(name)} bytes: ${name}`);
}

/** The file chosen for every path, by path. */
function plan(paths: readonly string[]): Record<string, string> {
  const files = planNames(paths.map((path) => ({ id: path, segments: sourceSegments(path) })));
  return Object.fromEntries(paths.map((path) => [path, files.get(path)!.join('/')]));
}

/** A fixed pseudo-random order, so that a failure can be reproduced. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const result = [...items];
  let state = seed;
  for (let index = result.length - 1; index > 0; index -= 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const other = state % (index + 1);
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}

const HOSTILE_PATHS = [
  '../../etc/passwd',
  '/etc/passwd',
  '//server/share/x.md',
  'a/../../b.md',
  './a.md',
  'a/./b.md',
  '..',
  '.',
  '',
  '/',
  'C:/Windows/system32/x.md',
  'C:\\Windows\\x.md',
  'c:x.md',
  '..\\..\\x.md',
  '\\\\server\\share\\x.md',
  `a${NUL}b.md`,
  `${NUL}`,
  'a/b/',
  'a//b.md',
  '~/x.md',
  'NUL',
  'dir/CON/x.md',
  'dir/trailing. /x.md',
  `lone${LONE_SURROGATE}.md`,
];

const CORPUS = [
  ...HOSTILE_PATHS,
  'README.md',
  'Readme.md',
  'readme.md',
  'README--2.md',
  'Docs/Guide/a.md',
  'docs/guide/b.md',
  'docs/Guide/c.md',
  'DOCS/GUIDE/d.md',
  'notes',
  'notes/a.md',
  'Notes',
  `${CAFE_NFC}/menu.md`,
  `${CAFE_NFD}/menu.md`,
  `${CAFE_NFC}.md`,
  `${CAFE_NFD}.md`,
  'Ａ.md',
  'A.md',
  'straße.md',
  'STRASSE.md',
  'Q&A: what? "why".md',
  '100%.md',
  '100%25.md',
  'a%3Ab.md',
  'a:b.md',
  '指南/新员工 入职.md',
  '指南/差旅：报销？.md',
  'com1.txt',
  'COM1.TXT',
  'aux',
  'prn.tar.gz',
  'trailing.',
  'trailing ',
  'trailing',
  `${'长'.repeat(120)}.md`,
  `${'长'.repeat(119)}短.md`,
  `${'x'.repeat(300)}.md`,
  `${'X'.repeat(300)}.md`,
  `${'d'.repeat(260)}/${'e'.repeat(260)}/f.md`,
  `${'D'.repeat(260)}/g.md`,
];

describe('export file names', () => {
  it('escapes what some file system refuses and leaves everything else alone', () => {
    const cases: Array<[string, string]> = [
      ['policy.md', 'policy.md'],
      ['新员工 入职.md', '新员工 入职.md'],
      ['差旅：报销？.md', '差旅：报销？.md'],
      ['Q&A: what? "why".md', 'Q&A%3A what%3F %22why%22.md'],
      ['a<b>c|d*e.md', 'a%3Cb%3Ec%7Cd%2Ae.md'],
      ['back\\slash', 'back%5Cslash'],
      ['a/b', 'a%2Fb'],
      ['100%.md', '100%25.md'],
      ['a%3Ab.md', 'a%253Ab.md'],
      [`nul${NUL}byte`, 'nul%00byte'],
      ['tab\there\nand a line', 'tab%09here%0Aand a line'],
      [`del${String.fromCharCode(0x7f)}c1${String.fromCharCode(0x85)}`, 'del%7Fc1%C2%85'],
      [`lone${LONE_SURROGATE}`, 'lone%ED%A0%80'],
      ['emoji 😀.md', 'emoji 😀.md'],
      ['-leading-dash.md', '-leading-dash.md'],
      ['.hidden', '.hidden'],
    ];
    for (const [original, escaped] of cases) {
      assert.equal(escapeName(original), escaped, JSON.stringify(original));
      assertPortable(escaped);
    }
    // Decoding the escapes gives the name back, so the mapping loses nothing.
    for (const [original] of cases.filter(([name]) => !name.includes(LONE_SURROGATE))) {
      assert.equal(unescapeName(escapeName(original)), original, JSON.stringify(original));
    }
  });

  it('escapes the last character of a name that ends in a dot or a space, which covers "." and ".."', () => {
    const cases: Array<[string, string]> = [
      ['.', '%2E'],
      ['..', '.%2E'],
      ['...', '..%2E'],
      ['notes.', 'notes%2E'],
      ['notes ', 'notes%20'],
      ['notes. ', 'notes.%20'],
      [' ', '%20'],
      ['a.b', 'a.b'],
      [' leading space', ' leading space'],
    ];
    for (const [original, escaped] of cases) {
      assert.equal(escapeName(original), escaped, JSON.stringify(original));
      assert.equal(unescapeName(escaped), original);
      assertPortable(escaped);
    }
  });

  it('takes Windows device names apart, in any letter case and with any extension', () => {
    const cases: Array<[string, string]> = [
      ['CON', 'CO%4E'],
      ['con', 'co%6E'],
      ['Prn', 'Pr%6E'],
      ['AUX', 'AU%58'],
      ['nul', 'nu%6C'],
      ['NUL.txt', 'NU%4C.txt'],
      ['nul.tar.gz', 'nu%6C.tar.gz'],
      ['COM1', 'COM%31'],
      ['com9.md', 'com%39.md'],
      ['LPT1', 'LPT%31'],
      ['lpt9.log', 'lpt%39.log'],
      ['COM¹', 'COM%C2%B9'],
      ['con .txt', 'co%6E .txt'],
      // Already no device name once the trailing dot or space is escaped.
      ['CON.', 'CON%2E'],
      ['CON ', 'CON%20'],
    ];
    for (const [original, escaped] of cases) {
      assert.equal(escapeName(original), escaped, original);
      assert.equal(unescapeName(escaped), original);
      assertPortable(escaped);
    }
    for (const harmless of ['console.md', 'CONFIG', 'com10.txt', 'lpt', 'nul_', 'a.con', 'aux-notes.md', 'icon', 'COM', 'xCON']) {
      assert.equal(escapeName(harmless), harmless);
    }
  });

  it('shortens a name longer than 255 bytes and tells it apart by a hash of the whole name', () => {
    const exact = `${'a'.repeat(252)}.md`;
    assert.equal(bytes(exact), 255);
    assert.equal(safeName(exact, 'file'), exact);

    const tooLong = `${'a'.repeat(253)}.md`;
    const shortened = safeName(tooLong, 'file');
    assert.match(shortened, /^a{241}~[0-9a-f]{10}\.md$/);
    assert.equal(bytes(shortened), 255);
    assert.equal(safeName(tooLong, 'file'), shortened, 'the same name every time');

    // Names that differ only at the end, past the cut, stay different.
    const other = safeName(`${'a'.repeat(252)}b.md`, 'file');
    assert.notEqual(other, shortened);
    assert.equal(other.slice(0, 241), shortened.slice(0, 241));

    // A cut never lands inside a character.
    const chinese = safeName(`${'长'.repeat(120)}.md`, 'file');
    assert.match(chinese, /^长{80}~[0-9a-f]{10}\.md$/);
    assert.ok(bytes(chinese) <= MAX_NAME_BYTES);
    const astral = safeName('😀'.repeat(100), 'directory');
    assert.match(astral, /^(?:😀){61}~[0-9a-f]{10}$/u);

    // Nor inside an escape: here the 241 bytes that are kept end in the middle of "%3A".
    for (const lead of [239, 240]) {
      const cut = safeName(`${'a'.repeat(lead)}:${'b'.repeat(40)}.md`, 'file');
      assert.match(cut, new RegExp(`^a{${lead}}~[0-9a-f]{10}\\.md$`), String(lead));
    }
    const whole = safeName(`${'a'.repeat(238)}:${'b'.repeat(40)}.md`, 'file');
    assert.match(whole, /^a{238}%3A~[0-9a-f]{10}\.md$/);

    // A directory has no extension to keep; neither has a file whose last dot starts something long.
    assert.match(safeName('d'.repeat(300), 'directory'), /^d{244}~[0-9a-f]{10}$/);
    assert.match(safeName(`v1.${'x'.repeat(300)}`, 'file'), /^v1\.x{241}~[0-9a-f]{10}$/);
    for (const name of [shortened, other, chinese, astral, whole]) assertPortable(name);
  });

  it('keeps every path inside the export, however it is written', () => {
    const files = plan(HOSTILE_PATHS);
    assert.deepEqual(
      Object.fromEntries(['../../etc/passwd', '/etc/passwd', 'a/../../b.md', './a.md', 'C:/Windows/system32/x.md', 'C:\\Windows\\x.md', '..\\..\\x.md', `a${NUL}b.md`].map((path) => [path, files[path]])),
      {
        '../../etc/passwd': '.%2E/.%2E/etc/passwd',
        '/etc/passwd': 'etc/passwd',
        'a/../../b.md': 'a/.%2E/.%2E/b.md',
        './a.md': '%2E/a.md',
        'C:/Windows/system32/x.md': 'C%3A/Windows/system32/x.md',
        'C:\\Windows\\x.md': 'C%3A%5CWindows%5Cx.md',
        '..\\..\\x.md': '..%5C..%5Cx.md',
        [`a${NUL}b.md`]: 'a%00b.md',
      },
    );
    for (const [path, file] of Object.entries(files)) {
      const segments = file.split('/');
      for (const segment of segments) assertPortable(segment);
      // Resolved the way each platform resolves a path, the file is below the directory it is written into.
      assert.equal(posix.resolve('/out', ...segments), `/out/${file}`, JSON.stringify(path));
      assert.equal(win32.resolve('C:\\out', ...segments), `C:\\out\\${segments.join('\\')}`, JSON.stringify(path));
      assert.ok(!win32.isAbsolute(file) && !posix.isAbsolute(file), JSON.stringify(path));
    }
    // A path made of nothing still gets a file, and each of them its own.
    assert.deepEqual([files[''], files['/']].sort(), ['_', '_--2']);
    assert.equal(new Set(Object.values(files)).size, HOSTILE_PATHS.length);
  });

  it('gives every name after the first a suffix when they differ only in letter case', () => {
    assert.deepEqual(plan(['readme.md', 'Readme.md', 'README.md', 'other.md']), {
      'README.md': 'README.md',
      'Readme.md': 'Readme--2.md',
      'readme.md': 'readme--3.md',
      'other.md': 'other.md',
    });
    // The suffix goes before the extension, or at the end when there is none.
    assert.deepEqual(plan(['Makefile', 'makefile', '.env', '.ENV', 'a.tar.gz', 'A.tar.gz']), {
      Makefile: 'Makefile',
      makefile: 'makefile--2',
      '.ENV': '.ENV',
      '.env': '.env--2',
      'A.tar.gz': 'A.tar.gz',
      'a.tar.gz': 'a.tar--2.gz',
    });
    // What counts is the name that is written: an escape may leave two names clashing, or tell them apart by itself.
    assert.deepEqual(plan(['a:B.md', 'A:b.md']), { 'A:b.md': 'A%3Ab.md', 'a:B.md': 'a%3AB--2.md' });
    assert.deepEqual(plan(['NUL.md', 'nul.md']), { 'NUL.md': 'NU%4C.md', 'nul.md': 'nu%6C.md' });
  });

  it('gives a suffix to names that differ only in their Unicode normalisation form', () => {
    assert.notEqual(CAFE_NFC, CAFE_NFD);
    assert.equal(collisionKey(CAFE_NFC), collisionKey(CAFE_NFD));
    assert.deepEqual(plan([`${CAFE_NFC}.md`, `${CAFE_NFD}.md`]), { [`${CAFE_NFD}.md`]: `${CAFE_NFD}.md`, [`${CAFE_NFC}.md`]: `${CAFE_NFC}--2.md` });
    // Compatibility forms and case folding that changes the length are covered by the same key.
    assert.deepEqual(plan(['Ａ.md', 'A.md']), { 'A.md': 'A.md', 'Ａ.md': 'Ａ--2.md' });
    assert.deepEqual(plan(['straße.md', 'STRASSE.md']), { 'STRASSE.md': 'STRASSE.md', 'straße.md': 'straße--2.md' });
    assert.notEqual(collisionKey('résumé.md'), collisionKey('resume.md'), 'an accent is not a matter of form');
  });

  it('tells directories apart at every level, and keeps the files of one directory together', () => {
    assert.deepEqual(plan(['docs/guide/b.md', 'Docs/Guide/a.md', 'docs/Guide/c.md', 'docs/Guide/C.md', 'DOCS/x.md', `${CAFE_NFC}/menu.md`, `${CAFE_NFD}/menu.md`]), {
      'DOCS/x.md': 'DOCS/x.md',
      'Docs/Guide/a.md': 'Docs--2/Guide/a.md',
      'docs/Guide/C.md': 'docs--3/Guide/C.md',
      'docs/Guide/c.md': 'docs--3/Guide/c--2.md',
      'docs/guide/b.md': 'docs--3/guide--2/b.md',
      [`${CAFE_NFD}/menu.md`]: `${CAFE_NFD}/menu.md`,
      [`${CAFE_NFC}/menu.md`]: `${CAFE_NFC}--2/menu.md`,
    });
  });

  it('tells a file apart from a directory of the same name, and leaves the directory as it is', () => {
    assert.deepEqual(plan(['notes', 'notes/a.md', 'notes/b.md', 'Notes']), {
      'notes/a.md': 'notes/a.md',
      'notes/b.md': 'notes/b.md',
      Notes: 'Notes--2',
      notes: 'notes--3',
    });
  });

  it('never moves a file out of its own name to make room for a suffix', () => {
    assert.deepEqual(plan(['a.md', 'A.md', 'A--2.md', 'a--3.md']), {
      'A--2.md': 'A--2.md',
      'A.md': 'A.md',
      'a--3.md': 'a--3.md',
      'a.md': 'a--4.md',
    });
  });

  it('keeps a suffixed name within the limit, and long names that clash apart', () => {
    const long = `${'x'.repeat(250)}.md`;
    const files = planNames([
      { id: 'r_2', segments: [long] },
      { id: 'r_1', segments: [long] },
      { id: 'r_3', segments: [long.toUpperCase()] },
    ]);
    assert.equal(files.get('r_3')![0], long.toUpperCase());
    // Of two items with exactly the same path, the one with the smaller id comes first.
    assert.match(files.get('r_1')![0]!, /^x{238}~[0-9a-f]{10}--2\.md$/);
    assert.match(files.get('r_2')![0]!, /^x{238}~[0-9a-f]{10}--3\.md$/);
    const names = [...files.values()].map((segments) => segments[0]!);
    for (const name of names) assertPortable(name);
    assert.equal(new Set(names.map(collisionKey)).size, 3);
  });

  it('chooses the same files whatever order the items come in', () => {
    const items = CORPUS.map((path, index) => ({ id: `r_${String(index).padStart(3, '0')}`, segments: sourceSegments(path) }));
    const expected = planNames(items);
    assert.equal(expected.size, CORPUS.length);
    for (let seed = 1; seed <= 25; seed += 1) {
      const again = planNames(shuffled(items, seed));
      for (const item of items) assert.deepEqual(again.get(item.id), expected.get(item.id), `${JSON.stringify(CORPUS[Number(item.id.slice(2))])} with seed ${seed}`);
    }
    assert.deepEqual(planNames([...items].reverse()), expected);
  });

  it('never lets two files, or a file and a directory, be taken for one on any file system', () => {
    const items = CORPUS.map((path, index) => ({ id: `r_${index}`, segments: sourceSegments(path) }));
    const files = planNames(items);
    const fileKeys = new Set<string>();
    const directories = new Map<string, string>();
    for (const item of items) {
      const segments = files.get(item.id)!;
      assert.equal(segments.length, item.segments.length);
      for (const segment of segments) assertPortable(segment);

      const key = segments.map(collisionKey).join('/');
      assert.ok(!fileKeys.has(key), `two files at ${segments.join('/')}`);
      fileKeys.add(key);
      // One original directory is one directory in the export, and the other way round.
      for (let depth = 1; depth < segments.length; depth += 1) {
        const written = segments.slice(0, depth).map(collisionKey).join('/');
        const original = item.segments.slice(0, depth).join('/');
        assert.equal(directories.get(written) ?? original, original, `${written} holds two directories`);
        directories.set(written, original);
      }
    }
    assert.equal(new Set(directories.values()).size, directories.size);
    for (const key of fileKeys) assert.ok(!directories.has(key), `${key} is a file and a directory`);
  });
});
