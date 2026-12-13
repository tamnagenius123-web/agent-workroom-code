// ORCH-B1 raw transcript BM25, then a coverage and proximity rerank (owner t995u).

export type RawMessage = { id: string; ts: number | string; text: string };
export type RawHit = { id: string; score: number };
export type RawRetrieval = { k: number; evidence: string[]; hits: RawHit[] };

const K1 = 1.2;
const B = 0.75;
const TOKEN_GAP = /[^\p{L}\p{N}_]+/u;
const NUMERIC_TS = /^-?\d+(?:\.\d+)?$/;

function tokenize(text: string): string[] {
  const folded = text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  return folded.split(TOKEN_GAP).filter((token) => token.length > 0);
}

function recencyKey(ts: number | string): number {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts === 'string' && NUMERIC_TS.test(ts)) {
    const numeric = Number(ts);
    if (Number.isFinite(numeric)) return numeric;
  }
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Number.NEGATIVE_INFINITY;
}

// +Infinity means "every row". Finite k stays the caller's floor so a request
// for 5 is still reported as 5 when the corpus is shorter. The slice below
// never reads past the corpus.
function resolveLimit(k: number, corpusSize: number): number {
  if (k === Number.POSITIVE_INFINITY) return corpusSize;
  if (!Number.isFinite(k) || k < 1) return 0;
  return Math.floor(k);
}

function uniqueTerms(query: string): string[] {
  return [...new Set(tokenize(query))];
}

function exactPhrase(tokens: readonly string[], terms: readonly string[]): boolean {
  const width = terms.length;
  if (width === 0 || tokens.length < width) return false;
  for (let start = 0; start + width <= tokens.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < width; offset += 1) {
      if (tokens[start + offset] !== terms[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

function minCoverSpan(tokens: readonly string[], required: ReadonlySet<string>): number {
  if (required.size === 0) return Number.POSITIVE_INFINITY;
  const counts = new Map<string, number>();
  let have = 0;
  let best = Number.POSITIVE_INFINITY;
  let left = 0;
  for (let right = 0; right < tokens.length; right += 1) {
    const token = tokens[right];
    if (token !== undefined && required.has(token)) {
      const next = (counts.get(token) ?? 0) + 1;
      counts.set(token, next);
      if (next === 1) have += 1;
    }
    while (have === required.size && left <= right) {
      const span = right - left + 1;
      if (span < best) best = span;
      const drop = tokens[left];
      left += 1;
      if (drop !== undefined && required.has(drop)) {
        const after = (counts.get(drop) ?? 0) - 1;
        counts.set(drop, after);
        if (after === 0) have -= 1;
      }
    }
  }
  return best;
}

export function rawRetrieve(messages: readonly RawMessage[], query: string, k: number): RawRetrieval {
  const limit = resolveLimit(k, messages.length);
  const none = (): RawRetrieval => ({ k: limit, evidence: [], hits: [] });
  if (limit === 0) return none();

  const queryTerms = uniqueTerms(query);
  const total = messages.length;
  if (queryTerms.length === 0 || total === 0) return none();

  const corpus = messages.map((message) => {
    const counts = new Map<string, number>();
    for (const token of tokenize(message.text)) counts.set(token, (counts.get(token) ?? 0) + 1);
    let length = 0;
    for (const count of counts.values()) length += count;
    return { id: message.id, when: recencyKey(message.ts), counts, length };
  });

  let lengthSum = 0;
  for (const doc of corpus) lengthSum += doc.length;
  const avgdl = lengthSum / total;
  if (avgdl === 0) return none();

  const idf = new Map<string, number>();
  for (const term of queryTerms) {
    let df = 0;
    for (const doc of corpus) if (doc.counts.has(term)) df += 1;
    if (df === 0) continue;
    idf.set(term, Math.log(1 + (total - df + 0.5) / (df + 0.5)));
  }

  const ranked: { id: string; score: number; when: number }[] = [];
  for (const doc of corpus) {
    const denomBase = K1 * (1 - B + B * (doc.length / avgdl));
    let score = 0;
    for (const term of queryTerms) {
      const tf = doc.counts.get(term);
      const weight = idf.get(term);
      if (tf === undefined || weight === undefined) continue;
      score += weight * (tf * (K1 + 1)) / (tf + denomBase);
    }
    if (!Number.isFinite(score) || score <= 0) continue;
    ranked.push({ id: doc.id, score, when: doc.when });
  }

  ranked.sort((left, right) => {
    if (left.score !== right.score) return right.score > left.score ? 1 : -1;
    if (left.when !== right.when) return right.when > left.when ? 1 : -1;
    if (left.id < right.id) return -1;
    if (right.id < left.id) return 1;
    return 0;
  });

  const take = Math.min(limit, total);
  const top = ranked.slice(0, take);
  return {
    k: limit,
    evidence: top.map((hit) => hit.id),
    hits: top.map((hit) => ({ id: hit.id, score: hit.score })),
  };
}

// BM25 stays the candidate generator. Rerank only reorders those hits:
// more distinct query terms, then an exact phrase, then a tighter term window,
// then the BM25 score, then newer text, then id.
export function rerank(messages: readonly RawMessage[], query: string, hits: readonly RawHit[]): RawHit[] {
  const terms = uniqueTerms(query);
  const byId = new Map(messages.map((message) => [message.id, message]));
  const ranked = hits.map((hit) => {
    const message = byId.get(hit.id);
    const tokens = message === undefined ? [] : tokenize(message.text);
    const present = new Set<string>();
    for (const term of terms) {
      if (tokens.includes(term)) present.add(term);
    }
    const covered = present.size;
    const phrase = terms.length > 0 && covered === terms.length && exactPhrase(tokens, terms) ? 1 : 0;
    let proximity = 0;
    if (covered > 0) {
      const span = minCoverSpan(tokens, present);
      if (Number.isFinite(span) && span > 0) proximity = covered / span;
    }
    return {
      id: hit.id,
      score: hit.score,
      when: message === undefined ? Number.NEGATIVE_INFINITY : recencyKey(message.ts),
      covered,
      phrase,
      proximity,
    };
  });

  ranked.sort((left, right) => {
    if (left.covered !== right.covered) return right.covered - left.covered;
    if (left.phrase !== right.phrase) return right.phrase - left.phrase;
    if (left.proximity !== right.proximity) return right.proximity > left.proximity ? 1 : -1;
    if (left.score !== right.score) return right.score > left.score ? 1 : -1;
    if (left.when !== right.when) return right.when > left.when ? 1 : -1;
    if (left.id < right.id) return -1;
    if (right.id < left.id) return 1;
    return 0;
  });

  return ranked.map((hit) => ({ id: hit.id, score: hit.score }));
}
