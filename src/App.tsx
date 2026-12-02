import { DragEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BibEntry, formatPerson, normalizeForMatch, parseBibtex } from './lib/bibtex';
import {
  ScoredCandidate,
  VERDICT_LABELS,
  buildCorrectedEntry,
  entryAuthors,
  entryDoi,
  entryTitle,
  entryVenue,
  entryYear,
  queryForEntry,
  rankCandidates,
  verdictFor
} from './lib/match';
import { SOURCE_LABELS, SearchQuery, SearchSettings, SourceId, SourceOutcome, googleScholarUrl, searchAll } from './lib/sources';

type Decision =
  | { kind: 'match'; text: string; candidateTitle: string }
  | { kind: 'original'; text: string }
  | { kind: 'edited'; text: string }
  | { kind: 'removed' };

type Item = {
  entry: BibEntry;
  search: 'queued' | 'searching' | 'done' | 'error';
  candidates: ScoredCandidate[];
  outcomes: SourceOutcome[];
  error?: string;
  selected: number;
  decision: Decision | null;
  /** Text of the edit box while editing, else null. */
  editing: string | null;
  editError?: string;
  /** Text of the "search again" box. */
  customQuery: string;
};

type Filter = 'all' | 'todo' | 'approved' | 'removed';

const SETTINGS_KEY = 'bibtexverifier.settings';
const CONCURRENCY = 2;

const DEFAULT_SETTINGS: SearchSettings = {
  email: '',
  openalexKey: '',
  s2Key: '',
  enabled: { crossref: true, openalex: true, semanticscholar: true }
};

function loadSettings(): SearchSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? 'null') as Partial<SearchSettings> | null;
    if (saved) return { ...DEFAULT_SETTINGS, ...saved, enabled: { ...DEFAULT_SETTINGS.enabled, ...saved.enabled } };
  } catch {
    /* ignore broken settings */
  }
  return DEFAULT_SETTINGS;
}

export default function App() {
  const sampleUrl = `${import.meta.env.BASE_URL}samples/sample.bib`;
  const [items, setItems] = useState<Item[]>([]);
  const [preambles, setPreambles] = useState<string[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [fileName, setFileName] = useState('');
  const [pasted, setPasted] = useState('');
  const [status, setStatus] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [settings, setSettings] = useState<SearchSettings>(loadSettings);
  const [copied, setCopied] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  useEffect(() => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }, [settings]);

  const updateItem = useCallback((index: number, patch: Partial<Item> | ((item: Item) => Partial<Item>)) => {
    setItems(current => current.map((item, i) => (i === index ? { ...item, ...(typeof patch === 'function' ? patch(item) : patch) } : item)));
  }, []);

  const runSearch = useCallback(
    async (index: number, entry: BibEntry, query: SearchQuery, signal: AbortSignal) => {
      updateItem(index, { search: 'searching', error: undefined });
      try {
        const { candidates, outcomes } = await searchAll(query, settingsRef.current, signal);
        const ranked = rankCandidates(entry, candidates);
        const allFailed = outcomes.length > 0 && outcomes.every(o => !o.ok);
        updateItem(index, {
          search: allFailed ? 'error' : 'done',
          error: allFailed ? 'Every source failed. Check your connection, then retry.' : undefined,
          candidates: ranked,
          outcomes,
          selected: 0
        });
      } catch (error) {
        if (signal.aborted) return;
        updateItem(index, { search: 'error', error: error instanceof Error ? error.message : String(error) });
      }
    },
    [updateItem]
  );

  async function searchQueue(entries: BibEntry[], signal: AbortSignal) {
    let next = 0;
    let finished = 0;
    async function worker() {
      while (next < entries.length && !signal.aborted) {
        const i = next++;
        await runSearch(i, entries[i], queryForEntry(entries[i]), signal);
        finished++;
        setStatus(finished < entries.length ? `Searched ${finished} of ${entries.length} entries...` : '');
        await new Promise(resolve => setTimeout(resolve, 250)); // stay polite to the free APIs
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  }

  function loadText(text: string, name: string) {
    const result = parseBibtex(text);
    if (result.entries.length === 0) {
      setStatus(result.warnings.length ? result.warnings.join(' ') : 'No BibTeX entries found in this input.');
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setFileName(name);
    setPreambles(result.preambles);
    setWarnings(result.warnings);
    setFilter('all');
    setItems(
      result.entries.map(entry => ({
        entry,
        search: 'queued',
        candidates: [],
        outcomes: [],
        selected: 0,
        decision: null,
        editing: null,
        customQuery: entryTitle(entry)
      }))
    );
    setStatus(`Searching ${result.entries.length} entries...`);
    void searchQueue(result.entries, controller.signal);
  }

  async function loadFile(file: File) {
    try {
      loadText(await file.text(), file.name);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not read this file.');
    } finally {
      if (fileInput.current) fileInput.current.value = '';
    }
  }

  async function loadSample() {
    const response = await fetch(sampleUrl);
    loadText(await response.text(), 'sample.bib');
  }

  function reset() {
    abortRef.current?.abort();
    setItems([]);
    setPreambles([]);
    setWarnings([]);
    setFileName('');
    setStatus('');
    setCopied(false);
  }

  function handleDrop(event: DragEvent<HTMLFormElement>) {
    event.preventDefault();
    event.currentTarget.classList.remove('dragging');
    const dropped = event.dataTransfer.files[0];
    if (dropped) void loadFile(dropped);
  }

  function retry(index: number, custom?: string) {
    const item = items[index];
    const controller = abortRef.current ?? new AbortController();
    const base = queryForEntry(item.entry);
    const query = custom && custom.trim() && custom.trim() !== base.title ? { title: custom.trim() } : base;
    void runSearch(index, item.entry, query, controller.signal);
  }

  function decide(index: number, decision: Decision | null) {
    updateItem(index, { decision, editing: null, editError: undefined });
    setCopied(false);
  }

  function saveEdit(index: number) {
    const text = items[index].editing ?? '';
    const parsed = parseBibtex(text);
    if (parsed.entries.length !== 1) {
      updateItem(index, { editError: parsed.entries.length === 0 ? `Not a valid BibTeX entry. ${parsed.warnings.join(' ')}` : 'Keep exactly one entry in the box.' });
      return;
    }
    decide(index, { kind: 'edited', text: text.trim() });
  }

  const counts = useMemo(() => {
    const approved = items.filter(i => i.decision && i.decision.kind !== 'removed').length;
    const removed = items.filter(i => i.decision?.kind === 'removed').length;
    const searching = items.filter(i => i.search === 'queued' || i.search === 'searching').length;
    return { approved, removed, todo: items.length - approved - removed, searching };
  }, [items]);

  const output = useMemo(() => {
    const blocks = [...preambles];
    for (const item of items) {
      if (item.decision && item.decision.kind !== 'removed') blocks.push(item.decision.text);
    }
    return blocks.join('\n\n') + '\n';
  }, [items, preambles]);

  const allDecided = items.length > 0 && counts.todo === 0;

  function download() {
    const blob = new Blob([output], { type: 'application/x-bibtex;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName.replace(/\.(bib|txt)$/i, '') + '.verified.bib';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function copy() {
    await navigator.clipboard.writeText(output);
    setCopied(true);
  }

  const visible = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => {
      if (filter === 'todo') return !item.decision;
      if (filter === 'approved') return item.decision && item.decision.kind !== 'removed';
      if (filter === 'removed') return item.decision?.kind === 'removed';
      return true;
    });

  return (
    <main>
      <h1>BibTexVerifier</h1>

      {items.length === 0 ? (
        <form
          className="dropzone"
          onSubmit={event => event.preventDefault()}
          onDragEnter={event => {
            event.preventDefault();
            event.currentTarget.classList.add('dragging');
          }}
          onDragOver={event => event.preventDefault()}
          onDragLeave={event => {
            event.preventDefault();
            event.currentTarget.classList.remove('dragging');
          }}
          onDrop={handleDrop}
        >
          <div className="dropzone-content">
            <span className="big">Drop a .bib file here</span>
            <div className="sub">
              Check each BibTeX entry against real publication records. This is useful for references written by an LLM, which can be invented or slightly wrong.
            </div>
            <div className="dropzone-instructions" aria-label="How BibTexVerifier works">
              <p>Your browser looks each entry up by title, author and DOI in Crossref, OpenAlex and Semantic Scholar, then shows the closest record next to your entry, with the differences highlighted.</p>
              <p>You approve every entry yourself: accept the matched record, keep your original, edit it by hand, or remove it. Nothing is accepted automatically, even an exact match.</p>
              <p>Once every entry has a decision, download the verified .bib. Citation keys are never changed. Your file is never uploaded; only the search queries (titles and author names) go to those public APIs.</p>
            </div>
            <div className="dropzone-actions">
              <button className="sample-link" type="button" onClick={() => void loadSample()}>
                Try the sample .bib
              </button>
              <button type="button" onClick={() => fileInput.current?.click()}>
                Choose .bib file
              </button>
            </div>
            <input
              ref={fileInput}
              type="file"
              accept=".bib,.txt,.bibtex,text/plain,application/x-bibtex"
              onChange={event => {
                const selected = event.currentTarget.files?.[0];
                if (selected) void loadFile(selected);
              }}
            />
            <details className="paste">
              <summary>Or paste BibTeX</summary>
              <textarea value={pasted} onChange={event => setPasted(event.target.value)} placeholder="@article{key, title = {...}, ...}" rows={8} />
              <button type="button" disabled={!pasted.trim()} onClick={() => loadText(pasted, 'pasted.bib')}>
                Verify pasted entries
              </button>
            </details>
            <SettingsPanel settings={settings} onChange={setSettings} />
            <div className="status" role="status">{status}</div>
          </div>
        </form>
      ) : (
        <section className="panel" aria-labelledby="review-title">
          <div className="order-head">
            <div>
              <h2 id="review-title">Review entries</h2>
              <div className="sub">
                {fileName}: approve, edit or remove each entry. {counts.searching > 0 ? `Searching (${counts.searching} left)...` : 'All searches finished.'}
              </div>
            </div>
            <div className="badge">
              {items.length - counts.todo} / {items.length} reviewed
            </div>
          </div>

          <div className="progress" aria-hidden="true">
            <span style={{ width: `${(counts.approved / items.length) * 100}%` }} className="progress-approved" />
            <span style={{ width: `${(counts.removed / items.length) * 100}%` }} className="progress-removed" />
          </div>

          {warnings.length > 0 ? (
            <div className="notice">
              <strong>{warnings.length} block{warnings.length === 1 ? '' : 's'} could not be parsed and will not be exported</strong>
              {warnings.map(w => (
                <span key={w}>{w}</span>
              ))}
            </div>
          ) : null}

          <div className="filters" role="tablist">
            {(
              [
                ['all', `All (${items.length})`],
                ['todo', `To review (${counts.todo})`],
                ['approved', `Approved (${counts.approved})`],
                ['removed', `Removed (${counts.removed})`]
              ] as [Filter, string][]
            ).map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={filter === id} className={filter === id ? 'filter active' : 'filter'} onClick={() => setFilter(id)}>
                {label}
              </button>
            ))}
          </div>

          <ul className="entry-list">
            {visible.map(({ item, index }) => (
              <EntryCard
                key={index}
                item={item}
                onSelect={selected => updateItem(index, { selected })}
                onDecide={decision => decide(index, decision)}
                onStartEdit={text => updateItem(index, { editing: text, editError: undefined })}
                onEditChange={text => updateItem(index, { editing: text })}
                onSaveEdit={() => saveEdit(index)}
                onCancelEdit={() => updateItem(index, { editing: null, editError: undefined })}
                onRetry={custom => retry(index, custom)}
                onCustomQuery={customQuery => updateItem(index, { customQuery })}
              />
            ))}
          </ul>
          {visible.length === 0 ? <p className="sub empty">Nothing here.</p> : null}

          <div className="actions">
            <button disabled={!allDecided} type="button" onClick={download} title={allDecided ? '' : 'Every entry needs a decision first'}>
              Download verified .bib
            </button>
            <button disabled={!allDecided} className="secondary" type="button" onClick={() => void copy()}>
              {copied ? 'Copied' : 'Copy to clipboard'}
            </button>
            <button className="secondary" type="button" onClick={reset}>
              Start over
            </button>
          </div>
          <div className="status" role="status">
            {allDecided
              ? `${counts.approved} entr${counts.approved === 1 ? 'y' : 'ies'} will be exported, ${counts.removed} removed.`
              : `${counts.todo} entr${counts.todo === 1 ? 'y still needs' : 'ies still need'} a decision before you can export.`}
            {status && counts.searching > 0 ? ` ${status}` : ''}
          </div>
        </section>
      )}
    </main>
  );
}

// ---------------------------------------------------------------------------

function SettingsPanel({ settings, onChange }: { settings: SearchSettings; onChange: (s: SearchSettings) => void }) {
  return (
    <details className="settings">
      <summary>Search settings</summary>
      <div className="settings-grid">
        <fieldset>
          <legend>Sources</legend>
          {(Object.keys(SOURCE_LABELS) as SourceId[]).map(id => (
            <label key={id} className="check">
              <input type="checkbox" checked={settings.enabled[id]} onChange={event => onChange({ ...settings, enabled: { ...settings.enabled, [id]: event.target.checked } })} />
              {SOURCE_LABELS[id]}
            </label>
          ))}
        </fieldset>
        <label>
          E-mail for the Crossref/OpenAlex polite pool (optional)
          <input type="email" value={settings.email} onChange={event => onChange({ ...settings, email: event.target.value.trim() })} placeholder="you@example.org" />
        </label>
        <label>
          OpenAlex API key (optional; without one, everyone on your IP shares a small daily quota)
          <input type="password" value={settings.openalexKey} onChange={event => onChange({ ...settings, openalexKey: event.target.value.trim() })} />
        </label>
        <label>
          Semantic Scholar API key (optional; anonymous calls are often rate limited)
          <input type="password" value={settings.s2Key} onChange={event => onChange({ ...settings, s2Key: event.target.value.trim() })} />
        </label>
        <p className="hint">These settings are saved in this browser only.</p>
      </div>
    </details>
  );
}

type CardProps = {
  item: Item;
  onSelect: (index: number) => void;
  onDecide: (decision: Decision | null) => void;
  onStartEdit: (text: string) => void;
  onEditChange: (text: string) => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onRetry: (custom?: string) => void;
  onCustomQuery: (text: string) => void;
};

const DECISION_LABELS: Record<Decision['kind'], string> = {
  match: 'Approved: using the matched record',
  original: 'Approved: keeping the original',
  edited: 'Approved: edited by hand',
  removed: 'Removed'
};

function EntryCard({ item, onSelect, onDecide, onStartEdit, onEditChange, onSaveEdit, onCancelEdit, onRetry, onCustomQuery }: CardProps) {
  const { entry, candidates, decision } = item;
  const best = candidates[0];
  const chosen = candidates[item.selected];
  const verdict = item.search === 'done' ? verdictFor(best) : null;
  const title = entryTitle(entry);
  const authors = entryAuthors(entry);
  const corrected = chosen ? buildCorrectedEntry(entry, chosen.candidate) : null;

  const header = (
    <div className="entry-head">
      <span className="order-number" aria-hidden="true">{entry.index + 1}</span>
      <div className="entry-head-text">
        <code className="cite-key">{entry.key}</code>
        <span className="entry-title">{title || <em>(no title)</em>}</span>
      </div>
      <span className="type-tag">{entry.type}</span>
      {item.search === 'queued' || item.search === 'searching' ? <span className="verdict searching">Searching...</span> : null}
      {item.search === 'error' ? <span className="verdict none">Search failed</span> : null}
      {verdict ? <span className={`verdict ${verdict}`}>{VERDICT_LABELS[verdict]}{best ? ` · ${Math.round(best.score * 100)}%` : ''}</span> : null}
    </div>
  );

  if (decision && item.editing === null) {
    return (
      <li className={`entry-item decided ${decision.kind}`}>
        {header}
        <div className="decided-row">
          <span>{DECISION_LABELS[decision.kind]}</span>
          <button className="link-button" type="button" onClick={() => onDecide(null)}>
            Change
          </button>
        </div>
      </li>
    );
  }

  const year = entryYear(entry);
  const venue = entryVenue(entry);
  const doi = entryDoi(entry);
  const c = chosen?.candidate;
  const venueDiffers = c && venue && c.venue ? normalizeForMatch(venue) !== normalizeForMatch(c.venue) : false;

  return (
    <li className="entry-item">
      {header}

      <div className="compare">
        <table>
          <thead>
            <tr>
              <th scope="col" />
              <th scope="col">Your entry</th>
              <th scope="col">
                {c ? (
                  <>
                    Matched record{' '}
                    <span className="source-tags">
                      {c.sources.map(s => (
                        <span key={s} className="source-tag">{SOURCE_LABELS[s]}</span>
                      ))}
                    </span>
                  </>
                ) : (
                  'Matched record'
                )}
              </th>
            </tr>
          </thead>
          <tbody>
            <Row label="Title" mine={title} theirs={c?.title} differs={!!chosen && chosen.titleSim < 0.97} />
            <Row
              label="Authors"
              mine={authors.map(formatPerson).join('; ')}
              theirs={c ? c.authors.map(formatPerson).join('; ') : undefined}
              differs={!!chosen && (chosen.missingAuthors.length > 0 || authors.length !== c!.authors.length)}
              note={chosen && chosen.missingAuthors.length ? `Not in record: ${chosen.missingAuthors.join(', ')}` : undefined}
            />
            <Row label="Year" mine={year ? String(year) : ''} theirs={c?.year ? String(c.year) : c ? '' : undefined} differs={!!chosen && chosen.yearSim !== null && chosen.yearSim < 1} />
            <Row label="Venue" mine={venue} theirs={c ? c.venue ?? '' : undefined} differs={venueDiffers} />
            <Row label="Type" mine={entry.type} theirs={c?.bibType} differs={!!c && c.bibType !== entry.type} />
            <Row label="DOI" mine={doi ?? ''} theirs={c ? c.doi ?? '' : undefined} differs={!!c && !!doi && !!c.doi && doi.toLowerCase() !== c.doi.toLowerCase()} />
          </tbody>
        </table>
      </div>

      <div className="links">
        <a href={googleScholarUrl(title, authors[0]?.family)} target="_blank" rel="noreferrer">Search Google Scholar</a>
        {c?.doi ? <a href={`https://doi.org/${c.doi}`} target="_blank" rel="noreferrer">Open DOI</a> : null}
        {c?.arxivId ? <a href={`https://arxiv.org/abs/${c.arxivId}`} target="_blank" rel="noreferrer">Open arXiv</a> : null}
        {c?.sourceUrl ? <a href={c.sourceUrl} target="_blank" rel="noreferrer">Open record</a> : null}
      </div>

      {item.search === 'error' ? <div className="notice">{item.error}</div> : null}
      {item.outcomes.some(o => !o.ok) ? (
        <div className="source-errors">
          {item.outcomes.filter(o => !o.ok).map(o => `${SOURCE_LABELS[o.source]}: ${o.error}`).join(' · ')}
        </div>
      ) : null}
      {item.search === 'done' && candidates.length === 0 ? (
        <div className="notice warn">No source returned anything for this entry. It may not exist: check it on Google Scholar before keeping it.</div>
      ) : null}
      {verdict === 'none' && candidates.length > 0 ? (
        <div className="notice warn">None of the records is close to this entry. It may be invented or badly garbled.</div>
      ) : null}

      {candidates.length > 1 ? (
        <details className="alternatives">
          <summary>Other candidates ({candidates.length - 1})</summary>
          <ul>
            {candidates.map((sc, i) => (
              <li key={i}>
                <label className="check">
                  <input type="radio" checked={item.selected === i} onChange={() => onSelect(i)} />
                  <span className="alt-score">{Math.round(sc.score * 100)}%</span>
                  <span>
                    {sc.candidate.title} <span className="muted">({sc.candidate.authors[0]?.family ?? '?'}{sc.candidate.authors.length > 1 ? ' et al.' : ''}, {sc.candidate.year ?? 'n.d.'}, {sc.candidate.sources.map(s => SOURCE_LABELS[s]).join(' + ')})</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <form
        className="requery"
        onSubmit={event => {
          event.preventDefault();
          onRetry(item.customQuery);
        }}
      >
        <input value={item.customQuery} onChange={event => onCustomQuery(event.target.value)} aria-label="Search query" />
        <button className="secondary small" type="submit" disabled={item.search === 'searching' || item.search === 'queued'}>
          Search again
        </button>
      </form>

      {item.editing !== null ? (
        <div className="editor">
          <textarea value={item.editing} onChange={event => onEditChange(event.target.value)} rows={Math.min(24, item.editing.split('\n').length + 2)} spellCheck={false} />
          {item.editError ? <div className="notice">{item.editError}</div> : null}
          <div className="decision-buttons">
            <button type="button" onClick={onSaveEdit}>Approve edited entry</button>
            <button className="secondary" type="button" onClick={onCancelEdit}>Cancel</button>
          </div>
        </div>
      ) : (
        <>
          <div className="previews">
            {corrected ? (
              <details>
                <summary>BibTeX if you accept the match</summary>
                <pre>{corrected}</pre>
              </details>
            ) : null}
            <details>
              <summary>Your original BibTeX</summary>
              <pre>{entry.raw}</pre>
            </details>
          </div>
          <div className="decision-buttons">
            <button
              type="button"
              className={verdict === 'weak' || verdict === 'none' ? 'secondary' : undefined}
              disabled={!corrected}
              onClick={() => corrected && onDecide({ kind: 'match', text: corrected, candidateTitle: c!.title })}>
              Accept match
            </button>
            <button className="secondary" type="button" onClick={() => onDecide({ kind: 'original', text: entry.raw })}>
              Keep original
            </button>
            <button className="secondary" type="button" onClick={() => onStartEdit(corrected ?? entry.raw)}>
              Edit...
            </button>
            <button className="danger" type="button" onClick={() => onDecide({ kind: 'removed' })}>
              Remove
            </button>
          </div>
        </>
      )}
    </li>
  );
}

function Row({ label, mine, theirs, differs, note }: { label: string; mine: string; theirs?: string; differs: boolean; note?: string }) {
  return (
    <tr className={differs ? 'differs' : ''}>
      <th scope="row">{label}</th>
      <td>{mine || <span className="muted">—</span>}</td>
      <td>
        {theirs === undefined ? <span className="muted">—</span> : theirs || <span className="muted">—</span>}
        {note ? <div className="row-note">{note}</div> : null}
      </td>
    </tr>
  );
}
