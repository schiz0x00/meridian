/* Fuzzy subsequence matching with scoring, for the command palette. */

export interface FuzzyMatch {
  /** True when `query` is a subsequence of `target`. */
  match: boolean;
  /** Higher is better. 0 when no match. */
  score: number;
  /** Indices in `target` that matched query characters. */
  indices: number[];
}

const NO_MATCH: FuzzyMatch = { match: false, score: 0, indices: [] };

function isBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1];
  const curr = text[index];
  if (prev === undefined || curr === undefined) return false;
  // Boundary after separators, space, or a case transition.
  if (/[\s\-_/:.]/.test(prev)) return true;
  if (prev === prev.toLowerCase() && curr === curr.toUpperCase()) return true;
  return false;
}

/**
 * Score `query` against `target`. Subsequence matching; rewards contiguous
 * runs, word boundaries, and prefix matches. Case-insensitive.
 */
export function fuzzyMatch(query: string, target: string): FuzzyMatch {
  const q = query.trim();
  if (q === "") return { match: true, score: 1, indices: [] };
  if (target === "") return NO_MATCH;

  const qLower = q.toLowerCase();
  const tLower = target.toLowerCase();

  // Fast path: exact substring.
  const subIndex = tLower.indexOf(qLower);
  if (subIndex >= 0) {
    const indices = Array.from({ length: qLower.length }, (_, i) => subIndex + i);
    let score = 1000 - subIndex;
    if (subIndex === 0) score += 500;
    if (isBoundary(target, subIndex)) score += 200;
    score += qLower.length * 10;
    return { match: true, score, indices };
  }

  const indices: number[] = [];
  let score = 0;
  let ti = 0;
  let prevMatchIndex = -2;

  for (let qi = 0; qi < qLower.length; qi++) {
    const ch = qLower[qi];
    if (ch === undefined) break;
    let found = -1;
    for (let i = ti; i < tLower.length; i++) {
      if (tLower[i] === ch) {
        found = i;
        break;
      }
    }
    if (found === -1) return NO_MATCH;
    indices.push(found);
    score += 10;
    if (found === prevMatchIndex + 1) score += 15; // contiguous
    if (isBoundary(target, found)) score += 12; // word boundary
    if (found === qi) score += 8; // prefix-aligned
    prevMatchIndex = found;
    ti = found + 1;
  }

  // Penalize spread-out matches.
  const span = (indices[indices.length - 1] ?? 0) - (indices[0] ?? 0);
  score -= Math.max(0, span - qLower.length) * 1.5;
  // Shorter targets rank slightly higher.
  score -= target.length * 0.05;

  return { match: true, score: Math.max(1, score), indices };
}

/** Rank a list of items by fuzzy score against a key. */
export function fuzzyFilter<T>(
  query: string,
  items: readonly T[],
  keyOf: (item: T) => string,
): Array<{ item: T; match: FuzzyMatch }> {
  const scored = items
    .map((item) => ({ item, match: fuzzyMatch(query, keyOf(item)) }))
    .filter((entry) => entry.match.match);
  scored.sort((a, b) => b.match.score - a.match.score);
  return scored;
}

/** Split `text` into matched/unmatched segments for highlighting. */
export function highlightSegments(
  text: string,
  indices: readonly number[],
): Array<{ text: string; match: boolean }> {
  if (indices.length === 0) return [{ text, match: false }];
  const set = new Set(indices);
  const segments: Array<{ text: string; match: boolean }> = [];
  let current = "";
  let currentMatch = set.has(0);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    const m = set.has(i);
    if (m !== currentMatch) {
      if (current) segments.push({ text: current, match: currentMatch });
      current = ch;
      currentMatch = m;
    } else {
      current += ch;
    }
  }
  if (current) segments.push({ text: current, match: currentMatch });
  return segments;
}
