/**
 * Removes conversational wrapping from a query before it is tokenized.
 *
 * Only wording that is all but certain to be wrapping is removed. A word that could be part
 * of what the user is looking for stays, even if it is often filler: leaving a little noise
 * in costs a few weak tokens, while cutting a real keyword loses the answer.
 */

const GREETING = /^(?:你好|您好|请问|hi|hello|hey)[，,。！!\s]+|^请问/iu;

// "帮我" never carries meaning at the start of a query.
const HELPER = /^(?:(?:请|麻烦(?:你|您)?)\s*)?(?:帮我|帮忙)[，,\s]*/u;

// "在知识库里" names where to look, which the caller has already decided.
const PLACE = /^(?:(?:请|麻烦(?:你|您)?)\s*)?(?:(?:在|从|到|去)\s*)?(?:知识库|wiki)\s*(?:里面|里边|里|中|上)?[，,\s]*/iu;

// Two-character search verbs are wrapping once something else already marked the query as a
// request ("帮我查询…"). On their own they may be the topic ("查询接口文档"), unless "一下" follows.
const VERB = /^(?:查询|查找|查查|搜索|搜搜|检索|找找|了解|知道|看看|问问|查|搜|找|问|看)/u;
const LONG_VERB = /^(?:查询|查找|查查|搜索|搜搜|检索|找找|了解|知道|看看|问问)/u;
const ONCE = /^一下/u;
// Wrapping only when a search verb follows: "我想了解…" yes, "我想家" no, "给我国企业…" no.
const WISH = /^(?:我想要?|我要|想要?|给我|替我)\s*/u;
const ABOUT = /^(?:关于|有关)\s*/u;
const SEPARATOR = /^[，,：:\s]+/u;

// "呢" is not stripped: it also ends ordinary nouns such as "毛呢".
const ZH_TAIL =
  /(?:是什么意思|是什么|是啥|指的是什么|指什么|有什么(?:区别|不同)|有何(?:区别|不同)|的(?:区别|不同)是什么)?吗?[？?。！!\s]*$/u;

const EN_MARKER = /^(?:please|pls|kindly|can you|could you|would you|help me(?: to)?)\s+/i;
const EN_SHELL = /^(?:what is|what's|what are|tell me about|look up|search for)\s+/i;
// "find" or "check" may be the topic itself, so they go only after an explicit request marker.
const EN_MARKED_VERB = /^(?:search|find|show me|explain|check)\s+(?:for\s+)?/i;
const EN_PLACE = /^(?:(?:in|from)\s+)?the\s+(?:wiki|knowledge base)\s+(?:for\s+)?/i;
const EN_TAIL = /[?!.\s]*$/;

function stripLead(query: string): string {
  let rest = query;
  let marked = false;

  for (let previous = ''; previous !== rest; ) {
    previous = rest;
    rest = rest.replace(GREETING, '');
  }

  const helper = HELPER.exec(rest);
  if (helper) {
    rest = rest.slice(helper[0].length);
    marked = true;
  }
  const place = PLACE.exec(rest);
  if (place) {
    rest = rest.slice(place[0].length);
    marked = true;
  }

  // "我想了解一下 X": the wish only counts as wrapping when a search verb follows it.
  const wish = WISH.exec(rest);
  const afterWish = wish ? rest.slice(wish[0].length) : rest;
  const verb = VERB.exec(afterWish);
  if (verb) {
    const afterVerb = afterWish.slice(verb[0].length);
    const once = ONCE.exec(afterVerb);
    const isLong = LONG_VERB.test(afterWish);
    if (once || (isLong && (marked || wish !== null))) {
      rest = afterVerb.slice(once ? once[0].length : 0).replace(SEPARATOR, '').replace(ABOUT, '');
      marked = true;
    }
  }

  const english = EN_MARKER.exec(rest);
  if (english) {
    rest = rest.slice(english[0].length).replace(EN_MARKED_VERB, '').replace(EN_PLACE, '');
  }
  rest = rest.replace(EN_SHELL, '');

  return rest.replace(SEPARATOR, '');
}

function stripTail(query: string): string {
  return query.replace(ZH_TAIL, '').replace(EN_TAIL, '');
}

/**
 * The query with conversational wrapping removed. If removing it would leave nothing,
 * the less aggressive form is kept, so a query is never normalised into emptiness.
 */
export function normalizeQuery(query: string): string {
  const collapsed = query.trim().replace(/\s+/gu, ' ');
  const withoutLead = stripLead(collapsed).trim();
  const withoutTail = stripTail(withoutLead).trim();
  const location = /^(\p{Script=Han}{2,16}?)(?:在哪儿|在哪里|在哪)$/u.exec(withoutTail);
  // Keep the verb in a full sentence. It is wrapping when a short topic stands alone.
  const procedure = /^(\p{Script=Han}{2,4})(?:怎么处理|如何处理)$/u.exec(withoutTail);
  return location?.[1] || procedure?.[1] || withoutTail || withoutLead || collapsed;
}

// ICU separates content words from the grammatical characters in a spoken Chinese question.
// Keep literal matches first. The fallback requires two distinct words in the returned passage.
const chineseWords = new Intl.Segmenter('zh', { granularity: 'word' });
const questionWords = new Set(
  '怎么 怎样 如何 为什么 什么 多少 哪些 哪个 哪里 哪儿 时候 谁的 是否 能否 可以 能够 需要 应该 仍然 还有 已经 如果 一个 这个 那个 这些 那些 这样 那样 我们 你们 他们 有人 一下 一直 到底 现在 还是'.split(' '),
);

export function spokenKeywords(query: string): string[] {
  if (query.length < 9 || !/[吗么谁几怎哪啥能得？?]|如何|是否|多少/u.test(query) || !/\p{Script=Han}/u.test(query)) return [];
  const terms = new Set<string>();
  for (const { segment, isWordLike } of chineseWords.segment(query)) {
    if (isWordLike && segment.length >= 2 && !questionWords.has(segment)) terms.add(segment);
  }
  return terms.size >= 2 && terms.size <= 12 ? [...terms] : [];
}
