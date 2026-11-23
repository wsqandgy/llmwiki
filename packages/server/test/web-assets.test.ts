import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { before, describe, it } from 'node:test';

import { CONTENT_SECURITY_POLICY, DEFAULT_WEB_DIR, loadWebAssets } from '../src/web/static.ts';

const ASSETS = join(DEFAULT_WEB_DIR, 'assets');
const scripts = readdirSync(ASSETS).filter((name) => name.endsWith('.js'));
const source = (name: string): string => readFileSync(join(ASSETS, name), 'utf8');

/** Just enough of a document for the page's own code to build a tree in, and for a test to read it back. */
class FakeNode {
  tagName: string;
  children: FakeNode[] = [];
  attributes: Record<string, string> = {};
  text: string | undefined;

  constructor(tag: string, text?: string) {
    this.tagName = tag.toUpperCase();
    this.text = text;
  }
  setAttribute(name: string, value: unknown): void {
    this.attributes[name] = String(value);
  }
  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes);
  }
  addEventListener(): void {}
  get childNodes(): FakeNode[] {
    return this.children;
  }
  /** Written out the way a browser would serialise it: text escaped, never interpreted. */
  toString(): string {
    if (this.text !== undefined) return this.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const attributes = Object.entries(this.attributes)
      .map(([name, value]) => ` ${name}="${value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}"`)
      .join('');
    return `<${this.tagName.toLowerCase()}${attributes}>${this.children.join('')}</${this.tagName.toLowerCase()}>`;
  }
  /** Every element of the tree, depth first. */
  elements(): FakeNode[] {
    return this.text !== undefined ? [] : [this, ...this.children.flatMap((child) => child.elements())];
  }
}

describe('the files of the web interface', () => {
  it('are all found by the server, and need nothing the content policy refuses', () => {
    const assets = loadWebAssets()!;
    assert.deepEqual([...assets.files.keys()].sort(), [...scripts, 'style.css'].sort());
    const page = assets.index.data.toString('utf8');
    assert.match(page, /<script type="module" src="\/web\/assets\/app\.js"><\/script>/);
    assert.match(CONTENT_SECURITY_POLICY, /script-src 'self'/);

    for (const name of scripts) {
      const text = source(name);
      // Text is never turned into markup or code, by any route.
      assert.doesNotMatch(text, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|srcdoc|javascript:/, name);
      // Only its own modules are imported, by relative path: nothing comes from another server.
      for (const [, specifier] of text.matchAll(/^import\s[^'"]*['"]([^'"]+)['"]/gm)) {
        assert.match(specifier!, /^\.\/[a-z0-9-]+\.js$/, `${name} imports ${specifier}`);
        assert.ok(scripts.includes(specifier!.slice(2)), `${name} imports ${specifier}, which does not exist`);
      }
      // The one address in the code is the name of the SVG namespace, which is never fetched.
      assert.doesNotMatch(text.replaceAll('http://www.w3.org/2000/svg', ''), /https?:\/\/(?!localhost)[a-z0-9.-]+\.[a-z]{2,}/i, `${name} names another server`);
    }
    const style = source('style.css');
    assert.doesNotMatch(style, /url\(|@import|expression\(/, 'the stylesheet loads nothing');
  });

  it('has every text in both languages', async () => {
    const { dictionaries } = (await import(pathToFileURL(join(ASSETS, 'i18n.js')).href)) as { dictionaries: { en: Record<string, string>; zh: Record<string, string> } };
    assert.deepEqual(Object.keys(dictionaries.zh).sort(), Object.keys(dictionaries.en).sort());

    const used = new Set<string>();
    const families = new Set<string>();
    /** The first argument of a call that opens at `from`: up to the comma or bracket that ends it. */
    const firstArgument = (text: string, from: number): string => {
      let depth = 0;
      for (let at = from; at < text.length; at += 1) {
        if ('([{'.includes(text[at]!)) depth += 1;
        else if (')]}'.includes(text[at]!) && (depth -= 1) < 0) return text.slice(from, at);
        else if (text[at] === ',' && depth === 0) return text.slice(from, at);
      }
      return text.slice(from);
    };
    for (const name of scripts) {
      const text = source(name);
      for (const call of text.matchAll(/\bt\(/g)) {
        const argument = firstArgument(text, call.index + call[0].length);
        // One key, or a choice between keys: t(condition ? 'a' : 'b'). A literal without a dot
        // that is no key is something the condition compares with.
        for (const [, key] of argument.matchAll(/'([^']+)'/g)) if (key!.includes('.') || key! in dictionaries.en) used.add(key!);
        // A key completed at run time: t(`nav.${name}`).
        const family = /^\s*`([a-zA-Z.]+\.)\$\{/.exec(argument);
        if (family) families.add(family[1]!);
      }
    }
    const missing = [...used].filter((key) => !(key in dictionaries.en));
    assert.deepEqual(missing, [], 'texts the page asks for and the dictionary does not have');
    for (const prefix of families) {
      assert.ok(Object.keys(dictionaries.en).some((key) => key.startsWith(prefix)), `no text starts with ${prefix}`);
    }
    // Nothing is carried along unused, except where the key is completed at run time.
    const unused = Object.keys(dictionaries.en).filter((key) => !used.has(key) && ![...families].some((prefix) => key.startsWith(prefix)));
    assert.deepEqual(unused, []);
    // Placeholders are the same in both languages.
    for (const [key, text] of Object.entries(dictionaries.en)) {
      const names = (value: string): string[] => [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();
      assert.deepEqual(names(dictionaries.zh[key]!), names(text), key);
    }
  });
});

describe('rendering Markdown in the page', () => {
  let render: (text: string) => FakeNode;

  before(async () => {
    const scope = globalThis as Record<string, unknown>;
    scope['Node'] = FakeNode;
    scope['document'] = {
      createElement: (tag: string) => new FakeNode(tag),
      createElementNS: (_namespace: string, tag: string) => new FakeNode(tag),
      createTextNode: (text: string) => new FakeNode('#text', text),
    };
    const { renderMarkdown } = (await import(pathToFileURL(join(ASSETS, 'markdown.js')).href)) as {
      renderMarkdown: (text: string, context: { wikiLink: (target: string, label: string) => FakeNode }) => FakeNode;
    };
    const wikiLink = (target: string, label: string): FakeNode => {
      const node = new FakeNode('a');
      node.setAttribute('href', `#/entry/${encodeURIComponent(target)}`);
      node.append(new FakeNode('#text', label));
      return node;
    };
    render = (text) => renderMarkdown(text, { wikiLink });
  });

  it('never turns text into markup, whatever the text is', () => {
    const hostile = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '[click](javascript:alert(1))',
      '[click](JaVaScRiPt:alert(1))',
      '[click](data:text/html,<script>alert(1)</script>)',
      '[click]( vbscript:msgbox(1) )',
      '![x](https://tracker.example/pixel.png)',
      '<a href="javascript:alert(1)">x</a>',
      '<iframe src="https://evil.example"></iframe>',
      '[[<img src=x onerror=alert(1)>]]',
      '```\n</code></pre><script>alert(1)</script>\n```',
      '| <script>alert(1)</script> | b |\n|---|---|\n| <b>c</b> | d |',
      '<https://ok.example/"onmouseover="alert(1)>',
      '# <svg onload=alert(1)>',
      '> <style>body{display:none}</style>',
      '- <object data="x"></object>',
    ].join('\n\n');
    const tree = render(hostile);
    const allowed = new Set(['DIV', 'P', 'A', 'CODE', 'PRE', 'H1', 'BLOCKQUOTE', 'UL', 'LI', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'SPAN']);
    for (const element of tree.elements()) {
      assert.ok(allowed.has(element.tagName), `unexpected <${element.tagName.toLowerCase()}>`);
      for (const [name, value] of Object.entries(element.attributes)) {
        assert.ok(['class', 'href', 'target', 'rel', 'title', 'data-language'].includes(name), `unexpected attribute ${name}`);
        if (name === 'href') assert.match(value, /^(https?:\/\/|mailto:|#\/)/, `a link to ${value}`);
      }
    }
    // What looked like markup is there to be read, as the characters it was written with.
    const html = String(tree);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.doesNotMatch(html, /<script|<img|<iframe|<svg|<style|<object/i);
    // An image is named and linked, never loaded.
    assert.match(html, /<a href="https:\/\/tracker\.example\/pixel\.png"[^>]*>\[image: x\]<\/a>/);
  });

  it('renders what entries and sources are written with', () => {
    const html = String(
      render(
        [
          '---\ntitle: 差旅报销\n---',
          '# 差旅报销',
          '出差返回后 **三十天内** 提交，见 [[发票规范]] 和 [[住宿标准|住宿]]。\n第二行接着写，snake_case_name 不是强调。',
          '1. 提交行程单\n2. 提交 `票据`\n   - 发票\n   - 小票',
          '| 城市 | 上限 |\n| --- | ---: |\n| 一类 | 450 元 |',
          '> 逾期不予受理。',
          '```sh\nllmwiki query -- "住宿"\n```',
          '详情见 https://example.com/policy。写信到 <mailto:hr@example.com>，或看[文件](docs/other.md)。',
          '---',
        ].join('\n\n'),
      ),
    );
    assert.match(html, /<pre class="front-matter">title: 差旅报销<\/pre>/);
    assert.match(html, /<h1>差旅报销<\/h1>/);
    assert.match(html, /<strong>三十天内<\/strong>/);
    assert.match(html, /<a href="#\/entry\/%E5%8F%91%E7%A5%A8%E8%A7%84%E8%8C%83">发票规范<\/a>/);
    assert.match(html, /<a href="#\/entry\/%E4%BD%8F%E5%AE%BF%E6%A0%87%E5%87%86">住宿<\/a>/);
    // Two lines of Chinese join without a space; an underscore inside a word is left alone.
    assert.match(html, /。第二行接着写，snake_case_name 不是强调。/);
    assert.match(html, /<ol><li>提交行程单<\/li><li>提交 <code>票据<\/code><ul><li>发票<\/li><li>小票<\/li><\/ul><\/li><\/ol>/);
    assert.match(html, /<th>城市<\/th><th class="align-right">上限<\/th>/);
    assert.match(html, /<td>一类<\/td><td class="align-right">450 元<\/td>/);
    assert.match(html, /<blockquote><p>逾期不予受理。<\/p><\/blockquote>/);
    assert.match(html, /<pre data-language="sh"><code>llmwiki query -- "住宿"<\/code><\/pre>/);
    // The full stop after the address is not part of it; a relative link cannot be followed and is not one.
    assert.match(html, /<a href="https:\/\/example\.com\/policy"[^>]*>https:\/\/example\.com\/policy<\/a>。/);
    assert.match(html, /<a href="mailto:hr@example\.com"/);
    assert.match(html, /<span class="dead-link" title="docs\/other\.md">文件<\/span>/);
    assert.match(html, /<hr><\/hr>/);
  });
});
