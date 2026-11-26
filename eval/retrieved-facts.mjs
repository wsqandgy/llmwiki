// Apply the existing compile-evidence scorer to the actual first five wiki hits.
import { numericFacts } from '../packages/server/src/compile/content-checks.ts';
import { reader } from './told.mjs';

export async function scoreRetrievedFacts(questions, query, getEntry, weights) {
  const rows = [];
  const entries = new Map();
  const load = (hit) => {
    const key = [hit.spaceId, hit.wikiId, hit.rev].join('/');
    if (!entries.has(key)) entries.set(key, getEntry(hit));
    return entries.get(key);
  };
  let next = 0;
  async function worker() {
    while (next < questions.length) {
      const q = questions[next++];
      const hits = (await query(q.question)).wikis.slice(0, 5);
      const eligible = hits.filter((w) => w.sources.some((s) => s.path === q.doc));
      const full = await Promise.all(eligible.map(async (hit) => {
        const w = await load(hit);
        return { title: w.title, summary: w.summary, text: [w.title, ...w.aliases, w.summary, w.judgment ?? '', w.body].join('\n') };
      }));
      const snippets = eligible.map((w) => ({
        title: w.title, summary: w.summary, text: [w.title, w.summary, ...w.excerpt.headingPath, w.excerpt.text].join('\n'),
      }));
      const numbers = numericFacts(q.answer);
      const fragments = q.evidence.split('……').filter((part) => part.trim());
      const pass = (documents) => {
        if (!documents.length) return false;
        const read = reader(documents, weights);
        return fragments.every((part) => read(part, [...numericFacts(part)].filter((n) => numbers.has(n))).told);
      };
      rows.push({
        id: q.id, sourceAmongFive: eligible.length > 0,
        firstFull: hits.length > 0 && hits[0] === eligible[0] && pass(full.slice(0, 1)),
        fiveFull: pass(full), fiveSnippets: pass(snippets), titles: hits.map((w) => w.title),
      });
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  rows.sort((a, b) => a.id.localeCompare(b.id));
  const metrics = ['sourceAmongFive', 'firstFull', 'fiveFull', 'fiveSnippets'];
  const misses = Object.fromEntries(metrics.map((key) => [key, rows.filter((r) => !r[key]).map((r) => r.id)]));
  const summary = Object.fromEntries(metrics.map((key) => [key, rows.length - misses[key].length]));
  return { summary, misses, rows };
}
