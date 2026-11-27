// Source relevance is defined by the existing labels. De-duplicate raw paths
// across both result lists for each question before aggregating.
export function retrievalQuality(questions, details) {
  const rows = new Map(details.map((row) => [row.id, row]));
  let correct = 0, relevant = 0, returned = 0, expected = 0, wikiFirst = 0, wikiShown = 0;
  for (const q of questions) {
    const { raw, wiki } = rows.get(q.id);
    const found = new Set([...raw, ...wiki.flat()]);
    const gold = new Set(q.expected);
    const matches = [...gold].filter((path) => found.has(path)).length;
    relevant += matches;
    returned += found.size;
    expected += gold.size;
    if (gold.size ? matches > 0 : !raw.length && !wiki.length) correct++;
    if (wiki.length) {
      wikiShown++;
      if (wiki[0].some((path) => gold.has(path))) wikiFirst++;
    }
  }
  const rate = (hits, total) => ({ hits, total, rate: total ? hits / total : null });
  return {
    questionAccuracy: rate(correct, questions.length), sourcePrecision: rate(relevant, returned),
    sourceRecall: rate(relevant, expected), firstWikiPrecision: rate(wikiFirst, wikiShown),
  };
}
