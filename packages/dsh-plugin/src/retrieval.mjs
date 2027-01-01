// Local lexical matching only. These small, curated groups expand reads, never writes.
const ALIASES = [
  ['connection pool', '连接池', '連線池', 'コネクションプール'],
  ['timeout', '超时', '逾時', 'タイムアウト', 'тайм-аут'],
  ['database', 'db', '数据库', '資料庫', 'データベース'],
  ['retry', 'retries', '重试', '重試', 'リトライ'],
  ['container', '容器', 'コンテナ', 'контейнер'],
  ['authentication', 'authn', '身份验证', '身分驗證', '認証'],
  ['permission denied', 'access denied', '权限不足', '權限不足', 'アクセス拒否'],
];
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORDS = new Intl.Segmenter('und', { granularity: 'word' });
const FIELD_WEIGHTS = [6, 3, 4, 3, 3, 3, 3];
const MAX_TERMS = 24;
const ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
const LITERAL_QUERY = /["\\%_]|(?<!\p{L})'|'(?!\p{L})/u;
const EDGE_PUNCT = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const STOPWORDS = new Set(
  "a an the and or but in on at to for of with by from as is am are was were be been being have has had do does did will would could should can may might must shall i me my we our you your he him his she her it its they them their this that these those what which who whom where when why how about into so if then just also very some any more there here way i'm i've i'd i'll it's don't doesn't didn't can't won't that's there's you're we're they're".split(' '),
);
const fold = value => value.normalize('NFKC').toLowerCase().normalize('NFD')
  .replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC').replace(/\s+/gu, ' ').trim();
const asciiFold = value => value.replace(/[A-Z]/g, char => char.toLowerCase());

function matcher(term, whole = false) {
  if (CJK.test(term) || (!whole && term.length > 2)) return field => field.includes(term);
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${term.replace(ESCAPE_RE, '\\$&')}(?![\\p{L}\\p{N}])`, 'u');
  return field => pattern.test(field);
}

const aliasMatchers = ALIASES.map(group => group.map(term => matcher(fold(term), true)));

function termsFor(query) {
  const raw = [], informative = [];
  for (const piece of query.split(' ')) {
    const cleaned = piece.replace(EDGE_PUNCT, '');
    if (!cleaned) continue;
    const stemmed = cleaned.replace(/['’]s$/u, '');
    const token = stemmed.length >= 2 ? stemmed : cleaned;
    raw.push(token);
    if (!STOPWORDS.has(cleaned) && !STOPWORDS.has(token)) informative.push(token);
  }
  const terms = new Set(informative.length ? informative : raw);
  if (CJK.test(query)) {
    // ICU words plus adjacent characters recover unspaced/mixed-script queries
    // where local segmentation may split a useful term into single characters.
    for (const { segment, isWordLike } of WORDS.segment(query)) {
      if (isWordLike && [...segment].length >= 2) terms.add(segment);
    }
    for (const match of query.matchAll(CJK_RUN)) {
      const chars = [...match[0]];
      for (let i = 1; i < chars.length && terms.size < MAX_TERMS; i++) terms.add(chars[i - 1] + chars[i]);
    }
  }
  return [...terms].slice(0, MAX_TERMS).map(term => matcher(term));
}

function bestWeight(fields, matches) {
  let weight = 0;
  for (let i = 0; i < fields.length; i++) {
    if (fields[i] && FIELD_WEIGHTS[i] > weight && matches(fields[i])) weight = FIELD_WEIGHTS[i];
  }
  return weight;
}

function scoreFor(query) {
  // Match double quotes, standalone single quotes, backslash and SQL wildcards
  // literally, while allowing in-word English apostrophes (e.g. farmer's, I've)
  // to tokenize normally.
  const literal = LITERAL_QUERY.test(query);
  const normalize = literal ? asciiFold : fold;
  const phrase = normalize(query);
  if (!phrase) return () => 0;
  const exactPhrase = literal ? field => field.includes(phrase) : matcher(phrase);
  const terms = literal ? [] : termsFor(phrase);
  const aliasGroups = literal ? [] : aliasMatchers.map(group => group.filter(matches => !matches(phrase)))
    .filter((group, i) => group.length < aliasMatchers[i].length && group.length > 0);

  return card => {
    const fields = [card.title, card.content, card.applicability, card.pitfall?.symptom,
      card.pitfall?.cause, card.pitfall?.resolution, card.pitfall?.verification].map(value => value && normalize(value));
    const exact = bestWeight(fields, exactPhrase);
    let score = exact ? 24 + 2 * exact : 0;
    for (const term of terms) {
      const weight = bestWeight(fields, term);
      if (weight) score += 5 + weight;
    }
    for (const group of aliasGroups) {
      const weight = bestWeight(fields, field => group.some(matches => matches(field)));
      if (weight) score += 2 + weight / 2;
    }
    return score;
  };
}

export function rankLexical(rows, query, limit) {
  const score = scoreFor(query);
  const ranked = [];
  for (const { body } of rows) {
    const card = JSON.parse(body);
    const weight = score(card);
    if (!weight || (ranked.length === limit && weight <= ranked.at(-1).weight)) continue;
    // Rows arrive in ID order; keep that deterministic order on equal scores.
    let low = 0, high = ranked.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (ranked[middle].weight < weight) high = middle;
      else low = middle + 1;
    }
    ranked.splice(low, 0, { card, weight });
    if (ranked.length > limit) ranked.pop();
  }
  return ranked.map(item => item.card);
}

// Personal retrieval is hybrid: semantic and lexical candidates are independent
// channels, so a low cosine score must not hide a matching card. Interleave both
// ranked lists (semantic first) and deduplicate by card id (`cardId` or legacy `id`).
export function mergeRetrieval(semantic, lexical, limit) {
  const seen = new Set(), first = [], second = [];
  const keyOf = card => card?.cardId ?? card?.id;
  for (const card of semantic ?? []) {
    const key = keyOf(card);
    if (!card || key === undefined || key === null || seen.has(key)) continue;
    seen.add(key); first.push(card);
  }
  for (const card of lexical ?? []) {
    const key = keyOf(card);
    if (!card || key === undefined || key === null || seen.has(key)) continue;
    seen.add(key); second.push(card);
  }
  const merged = [];
  for (let i = 0; i < Math.max(first.length, second.length) && merged.length < limit; i++) {
    if (i < first.length) merged.push(first[i]);
    if (merged.length < limit && i < second.length) merged.push(second[i]);
  }
  return merged;
}
