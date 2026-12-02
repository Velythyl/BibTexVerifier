import {
  BibEntry,
  Person,
  escapeBibValue,
  latexToText,
  normalizeForMatch,
  protectTitleCase,
  serializeEntry,
  splitAuthors
} from './bibtex';
import type { Candidate, SearchQuery } from './sources';

export type ScoredCandidate = {
  candidate: Candidate;
  score: number;
  titleSim: number;
  /** Share of the entry's author family names found in the candidate; null when the entry has no authors. */
  authorSim: number | null;
  /** 1 same year, 0.5 off by one (preprint vs. published), 0 otherwise; null when either side lacks a year. */
  yearSim: number | null;
  /** Entry authors not found in the candidate. */
  missingAuthors: string[];
};

export type Verdict = 'strong' | 'likely' | 'weak' | 'none';

export function verdictFor(best: ScoredCandidate | undefined): Verdict {
  if (!best) return 'none';
  if (best.score >= 0.9 && best.titleSim >= 0.92) return 'strong';
  if (best.score >= 0.72) return 'likely';
  if (best.score >= 0.5) return 'weak';
  return 'none';
}

export const VERDICT_LABELS: Record<Verdict, string> = {
  strong: 'Strong match',
  likely: 'Likely match',
  weak: 'Weak match',
  none: 'No match found'
};

// ---------------------------------------------------------------------------

export function entryTitle(entry: BibEntry): string {
  return latexToText(entry.fields.title ?? entry.fields.booktitle ?? '');
}

export function entryAuthors(entry: BibEntry): Person[] {
  const raw = entry.fields.author ?? entry.fields.editor ?? '';
  return raw ? splitAuthors(raw) : [];
}

export function entryYear(entry: BibEntry): number | undefined {
  const m = (entry.fields.year ?? entry.fields.date ?? '').match(/\d{4}/);
  return m ? Number(m[0]) : undefined;
}

export function entryVenue(entry: BibEntry): string {
  return latexToText(entry.fields.journal ?? entry.fields.booktitle ?? entry.fields.journaltitle ?? entry.fields.publisher ?? entry.fields.howpublished ?? '');
}

export function entryDoi(entry: BibEntry): string | undefined {
  const doi = entry.fields.doi?.trim();
  if (doi) return doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/\\_/g, '_');
  const url = entry.fields.url ?? '';
  return url.match(/doi\.org\/(10\.[^\s}]+)/i)?.[1];
}

export function entryArxiv(entry: BibEntry): string | undefined {
  if ((entry.fields.archiveprefix ?? entry.fields.eprinttype ?? '').toLowerCase() === 'arxiv' && entry.fields.eprint) return entry.fields.eprint;
  const text = `${entry.fields.journal ?? ''} ${entry.fields.url ?? ''} ${entry.fields.note ?? ''}`;
  return text.match(/(?:arxiv[:/ ]|abs\/)(\d{4}\.\d{4,5})/i)?.[1];
}

export function queryForEntry(entry: BibEntry): SearchQuery {
  const authors = entryAuthors(entry);
  return { title: entryTitle(entry), firstAuthor: authors[0]?.family, doi: entryDoi(entry), arxivId: entryArxiv(entry) };
}

// ---------------------------------------------------------------------------
// Similarity

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

export function titleSimilarity(a: string, b: string): number {
  const na = normalizeForMatch(a);
  const nb = normalizeForMatch(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const editSim = 1 - levenshtein(na, nb) / Math.max(na.length, nb.length);
  const ta = new Set(na.split(' '));
  const tb = new Set(nb.split(' '));
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  const dice = (2 * shared) / (ta.size + tb.size);
  return Math.max(editSim, dice * 0.98);
}

function familyKey(p: Person): string {
  return normalizeForMatch(p.family).replace(/\s+/g, '');
}

export function scoreCandidate(entry: BibEntry, candidate: Candidate): ScoredCandidate {
  const titleSim = titleSimilarity(entryTitle(entry), candidate.title);

  const mine = entryAuthors(entry);
  let authorSim: number | null = null;
  const missingAuthors: string[] = [];
  if (mine.length && candidate.authors.length) {
    const theirs = candidate.authors.map(familyKey);
    let found = 0;
    for (const p of mine) {
      const k = familyKey(p);
      // Compound or particle names ("van der Maaten" vs "Maaten") match on containment.
      if (k && theirs.some(t => t === k || (k.length > 3 && t.length > 3 && (t.endsWith(k) || k.endsWith(t))))) found++;
      else missingAuthors.push(p.family);
    }
    authorSim = found / mine.length;
    // Penalise large author-count differences (e.g. an invented author list on a real title).
    const ratio = Math.min(mine.length, candidate.authors.length) / Math.max(mine.length, candidate.authors.length);
    if (ratio < 0.5) authorSim *= 0.5 + ratio;
  }

  const myYear = entryYear(entry);
  let yearSim: number | null = null;
  if (myYear && candidate.year) {
    const diff = Math.abs(myYear - candidate.year);
    yearSim = diff === 0 ? 1 : diff === 1 ? 0.5 : 0;
  }

  let total = 0.65 * titleSim;
  let weight = 0.65;
  if (authorSim !== null) { total += 0.25 * authorSim; weight += 0.25; }
  if (yearSim !== null) { total += 0.1 * yearSim; weight += 0.1; }
  const score = total / weight;
  return { candidate, score, titleSim, authorSim, yearSim, missingAuthors };
}

/** Merges duplicate records (same DOI, or same title+year) across sources, keeping the richest one. */
export function dedupeCandidates(candidates: Candidate[]): Candidate[] {
  const out: Candidate[] = [];
  for (const c of candidates) {
    const titleKey = normalizeForMatch(c.title);
    const dup = out.find(o =>
      (o.doi && c.doi && o.doi.toLowerCase() === c.doi.toLowerCase()) ||
      (normalizeForMatch(o.title) === titleKey && (o.year === c.year || !o.year || !c.year) && o.bibType === c.bibType)
    );
    if (!dup) {
      out.push({ ...c, sources: [...c.sources] });
      continue;
    }
    for (const s of c.sources) if (!dup.sources.includes(s)) dup.sources.push(s);
    // Fill gaps from the duplicate.
    for (const k of ['venue', 'doi', 'arxivId', 'volume', 'number', 'pages', 'publisher', 'year'] as const) {
      if (dup[k] === undefined && c[k] !== undefined) (dup as Record<string, unknown>)[k] = c[k];
    }
    if (c.authors.length > dup.authors.length) dup.authors = c.authors;
  }
  return out;
}

export function rankCandidates(entry: BibEntry, candidates: Candidate[]): ScoredCandidate[] {
  // Among near-equal scores, prefer the record whose type agrees with the entry (e.g. the NeurIPS
  // version over the arXiv copy for an @inproceedings), then published records, then wider agreement.
  const rankKey = (s: ScoredCandidate) =>
    s.score + (s.candidate.bibType === entry.type ? 0.03 : 0) + (s.candidate.venue ? 0.01 : 0) + 0.005 * s.candidate.sources.length;
  return dedupeCandidates(candidates)
    .map(c => scoreCandidate(entry, c))
    .sort((a, b) => rankKey(b) - rankKey(a))
    .slice(0, 8);
}

// ---------------------------------------------------------------------------
// Building the corrected entry

function personToBib(p: Person): string {
  const family = escapeBibValue(p.family);
  const given = escapeBibValue(p.given);
  // Brace multi-word family names so BibTeX does not split them.
  const fam = /\s/.test(family) && !/^(van|von|de|der|da|di|la|le|du)\b/i.test(family) ? `{${family}}` : family;
  return given ? `${fam}, ${given}` : fam;
}

/** Fields the matched record is authoritative for; every other field of the original entry is kept. */
const REPLACED = new Set(['title', 'author', 'year', 'journal', 'booktitle', 'volume', 'number', 'pages', 'doi', 'publisher', 'eprint', 'archiveprefix', 'primaryclass', 'eprinttype', 'month', 'issue']);

/** Returns BibTeX for the entry corrected with the candidate's metadata. The citation key is kept. */
export function buildCorrectedEntry(entry: BibEntry, candidate: Candidate): string {
  const fields: [string, string][] = [];
  fields.push(['title', protectTitleCase(candidate.title)]);
  if (candidate.authors.length) fields.push(['author', candidate.authors.map(personToBib).join(' and ')]);
  if (candidate.bibType === 'article' && candidate.venue) fields.push(['journal', escapeBibValue(candidate.venue)]);
  if ((candidate.bibType === 'inproceedings' || candidate.bibType === 'incollection') && candidate.venue) fields.push(['booktitle', escapeBibValue(candidate.venue)]);
  if (candidate.volume) fields.push(['volume', escapeBibValue(candidate.volume)]);
  if (candidate.number) fields.push(['number', escapeBibValue(candidate.number)]);
  if (candidate.pages) fields.push(['pages', escapeBibValue(candidate.pages)]);
  if (candidate.year) fields.push(['year', String(candidate.year)]);
  if (candidate.publisher && (candidate.bibType === 'book' || candidate.bibType === 'incollection' || candidate.bibType === 'inproceedings')) {
    fields.push(['publisher', escapeBibValue(candidate.publisher)]);
  }
  if (candidate.doi) fields.push(['doi', candidate.doi]);
  if (candidate.arxivId) {
    fields.push(['eprint', candidate.arxivId]);
    fields.push(['archiveprefix', 'arXiv']);
  }
  if (candidate.url && !entry.fields.url) fields.push(['url', candidate.url]);

  // Keep the user's other fields (url, note, keywords, abstract, ...) verbatim.
  for (const name of entry.fieldOrder) {
    if (REPLACED.has(name) || fields.some(([n]) => n === name)) continue;
    fields.push([name, entry.fields[name]]);
  }
  return serializeEntry(candidate.bibType, entry.key, fields);
}
