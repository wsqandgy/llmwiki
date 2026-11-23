import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { QueryResponse, QueryWikiHit } from '@llmwiki/contracts';

import { renderQuery } from '../src/commands/query.ts';

const hit = (extra: Partial<QueryWikiHit>): QueryWikiHit => ({
  kind: 'wiki',
  spaceId: 's_1',
  wikiId: 'w_1',
  rev: 1,
  slug: 'invoice-rules',
  type: 'manual',
  title: 'Invoice rules',
  summary: 'What an invoice must show',
  evidence: null,
  judgment: null,
  excerpt: { headingPath: [], text: 'The invoice must carry the full company name.' },
  sources: [],
  links: [],
  relations: [],
  tags: [],
  ...extra,
});

describe('query output', () => {
  it('sets entries that are only linked context apart from entries that matched', () => {
    const response: QueryResponse = {
      query: 'tax',
      normalizedQuery: 'tax',
      wikis: [
        hit({}),
        hit({ wikiId: 'w_2', slug: 'travel-expenses', title: 'Travel expenses', via: { wikiId: 'w_1', slug: 'invoice-rules', linkType: 'mention', direction: 'in' } }),
        hit({ wikiId: 'w_3', slug: 'vat', title: 'VAT', via: { wikiId: 'w_1', slug: 'invoice-rules', linkType: 'related', direction: 'out' } }),
      ],
      raws: [],
    };
    const lines = renderQuery(response, 'space manual').split('\n');
    const noteAfter = (title: string): string => lines[lines.findIndex((line) => line.includes(`. ${title}  [`)) + 2]!;
    assert.match(noteAfter('Invoice rules'), /^ {3}Summary:/);
    assert.equal(noteAfter('Travel expenses'), '   Did not match the query itself; listed because it links to "invoice-rules"');
    assert.equal(noteAfter('VAT'), '   Did not match the query itself; listed because "invoice-rules" links to it as related');
  });

  it('says first which terms of the query were found nowhere', () => {
    const found: QueryResponse = { query: 'staff leave', normalizedQuery: 'staff leave', wikis: [hit({})], raws: [], absentTerms: ['leave'] };
    assert.equal(
      renderQuery(found, 'space manual').split('\n')[1],
      'These terms occur nowhere in what was searched: leave. The results match the other terms only.',
    );
    const empty: QueryResponse = { query: 'vpn reset', normalizedQuery: 'vpn reset', wikis: [], raws: [], absentTerms: ['vpn', 'reset'] };
    assert.equal(renderQuery(empty, 'space manual').split('\n')[2], 'These terms occur nowhere in what was searched: vpn, reset');
  });
});
