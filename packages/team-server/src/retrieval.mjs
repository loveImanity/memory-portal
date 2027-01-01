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
const MAX_TERMS = 12;
const ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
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
  const terms = new Set(query.split(' '));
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
  // Match quotes, backslash and SQL wildcard characters literally, as before.
  const literal = /["'\\%_]/u.test(query);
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
