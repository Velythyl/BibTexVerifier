// Client-side lookups against scholarly APIs that allow cross-origin browser requests.
// Google Scholar has no API and refuses cross-origin requests, so it is offered as a manual link instead.

import type { Person } from './bibtex';

export type SourceId = 'crossref' | 'openalex' | 'semanticscholar';

export const SOURCE_LABELS: Record<SourceId, string> = {
  crossref: 'Crossref',
  openalex: 'OpenAlex',
  semanticscholar: 'Semantic Scholar'
};

export type Candidate = {
  sources: SourceId[];
  /** Link to the record on its source site. */
  sourceUrl: string;
  title: string;
  authors: Person[];
  year?: number;
  /** BibTeX entry type this record maps to. */
  bibType: 'article' | 'inproceedings' | 'book' | 'incollection' | 'misc' | 'phdthesis' | 'techreport';
  /** Journal or proceedings name. */
  venue?: string;
  doi?: string;
  arxivId?: string;
  volume?: string;
  number?: string;
  pages?: string;
  publisher?: string;
  url?: string;
};

export type SearchSettings = {
  /** Optional e-mail sent to Crossref/OpenAlex for their faster "polite" pool. */
  email: string;
  /** Optional OpenAlex API key (without one, every IP shares a small free daily budget). */
  openalexKey: string;
  /** Optional Semantic Scholar API key. */
  s2Key: string;
  enabled: Record<SourceId, boolean>;
};

export type SearchQuery = {
  title: string;
  /** Family name of the first author, if any. */
  firstAuthor?: string;
  doi?: string;
  arxivId?: string;
};

const TIMEOUT_MS = 20_000;

/** Minimum gap between two requests to the same API. Each API also gets one request in flight at a time. */
const MIN_GAP_MS: Record<SourceId, number> = { crossref: 250, openalex: 150, semanticscholar: 1100 };
/** Waits before retrying after HTTP 429. Semantic Scholar's anonymous pool is so often saturated that retrying only slows every entry down. */
const RETRY_WAITS_MS: Record<SourceId, number[]> = { crossref: [2000, 6000], openalex: [2000, 6000], semanticscholar: [] };
/** After this many rate-limited requests in a row, a source is skipped for PAUSE_MS. */
const PAUSE_AFTER = 3;
const PAUSE_MS = 60_000;
const rateLimitStreak: Record<SourceId, number> = { crossref: 0, openalex: 0, semanticscholar: 0 };
const pausedUntil: Record<SourceId, number> = { crossref: 0, openalex: 0, semanticscholar: 0 };

const queues: Record<SourceId, Promise<unknown>> = {
  crossref: Promise.resolve(),
  openalex: Promise.resolve(),
  semanticscholar: Promise.resolve()
};

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('aborted', 'AbortError')); }, { once: true });
  });
}

/** Runs `task` after every earlier request to the same API has finished, then waits the API's minimum gap. */
function throttled<T>(source: SourceId, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  const run = queues[source].then(async () => {
    if (signal.aborted) throw new DOMException('aborted', 'AbortError');
    try {
      return await task();
    } finally {
      await new Promise(resolve => setTimeout(resolve, MIN_GAP_MS[source]));
    }
  });
  queues[source] = run.catch(() => undefined);
  return run;
}

async function getJson(source: SourceId, url: string, signal: AbortSignal, headers: Record<string, string> = {}): Promise<unknown> {
  const waits = RETRY_WAITS_MS[source];
  for (let attempt = 0; ; attempt++) {
    if (Date.now() < pausedUntil[source]) throw new Error('skipped for a minute after repeated rate limiting');
    // A 429 from an API usually carries no CORS header, so the browser reports it as a network
    // error (TypeError) instead of a readable status: treat both the same way.
    const response = await throttled(source, signal, async () => {
      const timeout = AbortSignal.timeout(TIMEOUT_MS);
      const combined = AbortSignal.any ? AbortSignal.any([signal, timeout]) : signal;
      try {
        return await fetch(url, { signal: combined, headers });
      } catch (error) {
        if (signal.aborted || !(error instanceof TypeError)) throw error;
        return null;
      }
    });
    if (response === null || response.status === 429 || response.status === 503) {
      if (++rateLimitStreak[source] >= PAUSE_AFTER) {
        pausedUntil[source] = Date.now() + PAUSE_MS;
        rateLimitStreak[source] = 0;
      }
      if (attempt < waits.length) {
        const retryAfter = Number(response?.headers.get('retry-after'));
        await sleep(retryAfter > 0 && retryAfter < 30 ? retryAfter * 1000 : waits[attempt], signal);
        continue;
      }
      throw new Error(response ? 'rate limited, use "Search again" in a minute' : 'unreachable or rate limited, use "Search again" in a minute');
    }
    rateLimitStreak[source] = 0;
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }
}

function splitDisplayName(name: string): Person {
  const words = name.trim().split(/\s+/);
  if (words.length === 1) return { given: '', family: words[0] };
  return { given: words.slice(0, -1).join(' '), family: words[words.length - 1] };
}

function cleanDoi(doi?: string | null): string | undefined {
  if (!doi) return undefined;
  return doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/^doi:/i, '').trim() || undefined;
}

function stripTags(value: string): string {
  return value.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Crossref

type CrossrefWork = {
  DOI?: string;
  title?: string[];
  author?: { given?: string; family?: string; name?: string }[];
  'container-title'?: string[];
  issued?: { 'date-parts'?: (number | null)[][] };
  published?: { 'date-parts'?: (number | null)[][] };
  type?: string;
  volume?: string;
  issue?: string;
  page?: string;
  publisher?: string;
  URL?: string;
};

const CROSSREF_TYPES: Record<string, Candidate['bibType']> = {
  'journal-article': 'article',
  'proceedings-article': 'inproceedings',
  'book-chapter': 'incollection',
  book: 'book',
  monograph: 'book',
  'edited-book': 'book',
  dissertation: 'phdthesis',
  report: 'techreport',
  'posted-content': 'misc'
};

function fromCrossref(work: CrossrefWork): Candidate | null {
  const title = stripTags(work.title?.[0] ?? '');
  if (!title) return null;
  const dateParts = work.issued?.['date-parts']?.[0] ?? work.published?.['date-parts']?.[0];
  const doi = cleanDoi(work.DOI);
  return {
    sources: ['crossref'],
    sourceUrl: doi ? `https://doi.org/${doi}` : work.URL ?? '',
    title,
    authors: (work.author ?? []).map(a => (a.family ? { given: a.given ?? '', family: a.family } : splitDisplayName(a.name ?? ''))),
    year: dateParts?.[0] ?? undefined,
    bibType: CROSSREF_TYPES[work.type ?? ''] ?? 'misc',
    venue: work['container-title']?.[0] ? stripTags(work['container-title'][0]) : undefined,
    doi,
    volume: work.volume,
    number: work.issue,
    pages: work.page?.replace(/-/g, '--'),
    publisher: work.publisher
  };
}

async function searchCrossref(q: SearchQuery, settings: SearchSettings, signal: AbortSignal): Promise<Candidate[]> {
  const mailto = settings.email ? `&mailto=${encodeURIComponent(settings.email)}` : '';
  const out: Candidate[] = [];
  if (q.doi) {
    const data = (await getJson('crossref', `https://api.crossref.org/works/${encodeURIComponent(q.doi)}?${mailto.slice(1)}`, signal)) as { message?: CrossrefWork } | null;
    const c = data?.message ? fromCrossref(data.message) : null;
    if (c) out.push(c);
  }
  const bibliographic = [q.title, q.firstAuthor].filter(Boolean).join(' ');
  const select = 'DOI,title,author,container-title,issued,published,type,volume,issue,page,publisher,URL';
  const data = (await getJson(
    'crossref', `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(bibliographic)}&rows=5&select=${select}${mailto}`,
    signal
  )) as { message?: { items?: CrossrefWork[] } } | null;
  for (const item of data?.message?.items ?? []) {
    const c = fromCrossref(item);
    if (c) out.push(c);
  }
  return out;
}

// ---------------------------------------------------------------------------
// OpenAlex

type OpenAlexWork = {
  id?: string;
  title?: string | null;
  display_name?: string | null;
  doi?: string | null;
  publication_year?: number | null;
  type?: string | null;
  authorships?: { author?: { display_name?: string } ; raw_author_name?: string }[];
  primary_location?: { source?: { display_name?: string; type?: string; host_organization_name?: string } | null; landing_page_url?: string | null } | null;
  locations?: { source?: { display_name?: string; type?: string } | null; landing_page_url?: string | null }[];
  biblio?: { volume?: string | null; issue?: string | null; first_page?: string | null; last_page?: string | null };
  ids?: { doi?: string; openalex?: string };
};

function fromOpenAlex(work: OpenAlexWork): Candidate | null {
  const title = stripTags(work.title ?? work.display_name ?? '');
  if (!title) return null;
  const source = work.primary_location?.source;
  const arxivLoc = (work.locations ?? []).find(loc => /arxiv\.org/i.test(loc.landing_page_url ?? ''));
  const arxivId = arxivLoc?.landing_page_url?.match(/arxiv\.org\/abs\/([^\s?#v]+(?:v\d+)?)/i)?.[1]?.replace(/v\d+$/, '');
  let doi = cleanDoi(work.doi);
  let bibType: Candidate['bibType'] = 'misc';
  if (work.type === 'book') bibType = 'book';
  else if (work.type === 'book-chapter') bibType = 'incollection';
  else if (work.type === 'dissertation') bibType = 'phdthesis';
  else if (source?.type === 'journal') bibType = 'article';
  else if (source?.type === 'conference') bibType = 'inproceedings';
  // arXiv-only records carry a 10.48550 DataCite DOI; keep it, but the record is a preprint.
  if (doi && /^10\.48550\//.test(doi)) bibType = 'misc';
  const isRepository = source?.type === 'repository';
  const first = work.biblio?.first_page;
  const last = work.biblio?.last_page;
  return {
    sources: ['openalex'],
    sourceUrl: work.id ?? '',
    title,
    authors: (work.authorships ?? []).map(a => splitDisplayName(a.author?.display_name ?? a.raw_author_name ?? '')).filter(p => p.family),
    year: work.publication_year ?? undefined,
    bibType,
    venue: isRepository ? undefined : source?.display_name,
    doi,
    arxivId,
    volume: work.biblio?.volume ?? undefined,
    number: work.biblio?.issue ?? undefined,
    pages: first ? (last && last !== first ? `${first}--${last}` : first) : undefined,
    publisher: source?.host_organization_name,
    url: !doi ? work.primary_location?.landing_page_url ?? undefined : undefined
  };
}

async function searchOpenAlex(q: SearchQuery, settings: SearchSettings, signal: AbortSignal): Promise<Candidate[]> {
  const params = new URLSearchParams();
  if (settings.email) params.set('mailto', settings.email);
  if (settings.openalexKey) params.set('api_key', settings.openalexKey);
  const extra = params.toString() ? `&${params}` : '';
  const out: Candidate[] = [];
  if (q.doi) {
    const work = (await getJson('openalex', `https://api.openalex.org/works/doi:${encodeURIComponent(q.doi)}?${extra.slice(1)}`, signal)) as OpenAlexWork | null;
    const c = work ? fromOpenAlex(work) : null;
    if (c) out.push(c);
  }
  // Punctuation (commas, colons) has meaning in OpenAlex filters; search on plain words.
  const words = q.title.replace(/[^\p{L}\p{N}\s-]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (words) {
    const data = (await getJson(
      'openalex', `https://api.openalex.org/works?search=${encodeURIComponent(words)}&per-page=5${extra}`,
      signal
    )) as { results?: OpenAlexWork[] } | null;
    for (const item of data?.results ?? []) {
      const c = fromOpenAlex(item);
      if (c) out.push(c);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Semantic Scholar

type S2Paper = {
  paperId?: string;
  title?: string;
  year?: number | null;
  venue?: string | null;
  url?: string;
  authors?: { name?: string }[];
  externalIds?: { DOI?: string; ArXiv?: string } | null;
  publicationTypes?: string[] | null;
  journal?: { name?: string; volume?: string; pages?: string } | null;
};

function fromS2(paper: S2Paper): Candidate | null {
  const title = paper.title?.trim();
  if (!title) return null;
  const types = paper.publicationTypes ?? [];
  let bibType: Candidate['bibType'] = 'misc';
  if (types.includes('Conference')) bibType = 'inproceedings';
  else if (types.includes('JournalArticle')) bibType = 'article';
  else if (types.includes('Book')) bibType = 'book';
  const doi = cleanDoi(paper.externalIds?.DOI);
  return {
    sources: ['semanticscholar'],
    sourceUrl: paper.url ?? (paper.paperId ? `https://www.semanticscholar.org/paper/${paper.paperId}` : ''),
    title,
    authors: (paper.authors ?? []).map(a => splitDisplayName(a.name ?? '')).filter(p => p.family),
    year: paper.year ?? undefined,
    bibType,
    venue: paper.journal?.name || paper.venue || undefined,
    doi,
    arxivId: paper.externalIds?.ArXiv,
    volume: paper.journal?.volume?.trim() || undefined,
    pages: paper.journal?.pages?.trim().replace(/\s*-+\s*/g, '--') || undefined
  };
}

async function searchSemanticScholar(q: SearchQuery, settings: SearchSettings, signal: AbortSignal): Promise<Candidate[]> {
  const headers: Record<string, string> = settings.s2Key ? { 'x-api-key': settings.s2Key } : {};
  const fields = 'title,year,venue,url,authors,externalIds,publicationTypes,journal';
  const data = (await getJson(
    'semanticscholar', `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(q.title)}&limit=5&fields=${fields}`,
    signal,
    headers
  )) as { data?: S2Paper[] } | null;
  return (data?.data ?? []).map(fromS2).filter((c): c is Candidate => c !== null);
}

// ---------------------------------------------------------------------------

export const SEARCHERS: Record<SourceId, (q: SearchQuery, s: SearchSettings, signal: AbortSignal) => Promise<Candidate[]>> = {
  crossref: searchCrossref,
  openalex: searchOpenAlex,
  semanticscholar: searchSemanticScholar
};

export type SourceOutcome = { source: SourceId; ok: boolean; count: number; error?: string };

/** Queries every enabled source in parallel. A failing source is reported, not fatal. */
export async function searchAll(
  q: SearchQuery,
  settings: SearchSettings,
  signal: AbortSignal
): Promise<{ candidates: Candidate[]; outcomes: SourceOutcome[] }> {
  const ids = (Object.keys(SEARCHERS) as SourceId[]).filter(id => settings.enabled[id]);
  const results = await Promise.allSettled(ids.map(id => SEARCHERS[id](q, settings, signal)));
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  const candidates: Candidate[] = [];
  const outcomes: SourceOutcome[] = results.map((r, i) => {
    if (r.status === 'fulfilled') {
      candidates.push(...r.value);
      return { source: ids[i], ok: true, count: r.value.length };
    }
    const message = r.reason instanceof Error ? r.reason.message : String(r.reason);
    return { source: ids[i], ok: false, count: 0, error: message.includes('Failed to fetch') ? 'network error or blocked request' : message };
  });
  return { candidates, outcomes };
}

export function googleScholarUrl(title: string, firstAuthor?: string): string {
  const q = firstAuthor ? `${title} ${firstAuthor}` : title;
  return `https://scholar.google.com/scholar?q=${encodeURIComponent(q)}`;
}
