// Small fuzzy matcher: subsequence match with bonuses for word starts and contiguity.
export interface FuzzyResult {
  score: number;
  indices: number[];
}

export function fuzzy(query: string, text: string): FuzzyResult | null {
  if (!query) return { score: 0, indices: [] };
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  // Fast path: substring.
  const sub = t.indexOf(q);
  if (sub >= 0) {
    const indices = Array.from({ length: q.length }, (_, i) => sub + i);
    const wordStart = sub === 0 || /[\s/_\-.]/.test(t[sub - 1]);
    return { score: 100 + (wordStart ? 40 : 0) - sub * 0.5 - t.length * 0.05, indices };
  }
  let qi = 0;
  let score = 0;
  let last = -2;
  const indices: number[] = [];
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) {
      indices.push(i);
      let s = 1;
      if (i === 0 || /[\s/_\-.]/.test(t[i - 1])) s += 8;
      if (last === i - 1) s += 5;
      score += s;
      last = i;
      qi++;
    }
  }
  if (qi < q.length) return null;
  return { score: score - t.length * 0.05, indices };
}

export function highlight(text: string, indices: number[], escape: (s: string) => string): string {
  if (!indices.length) return escape(text);
  const set = new Set(indices);
  let out = "";
  let inMark = false;
  for (let i = 0; i < text.length; i++) {
    const m = set.has(i);
    if (m && !inMark) {
      out += "<b>";
      inMark = true;
    } else if (!m && inMark) {
      out += "</b>";
      inMark = false;
    }
    out += escape(text[i]);
  }
  if (inMark) out += "</b>";
  return out;
}
