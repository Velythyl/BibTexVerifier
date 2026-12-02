import { describe, expect, it } from 'vitest';
import { parseBibtex } from './bibtex';
import { buildCorrectedEntry, rankCandidates, scoreCandidate, titleSimilarity, verdictFor } from './match';
import type { Candidate } from './sources';

const entry = parseBibtex(`@inproceedings{vaswani2017,
  title = {Attention is All you Need},
  author = {Vaswani, Ashish and Shazeer, Noam and Parmar, Niki},
  year = {2017},
  url = {https://example.org/paper},
  note = {keep me}
}`).entries[0];

const real: Candidate = {
  sources: ['crossref'],
  sourceUrl: '',
  title: 'Attention Is All You Need',
  authors: [
    { given: 'Ashish', family: 'Vaswani' },
    { given: 'Noam', family: 'Shazeer' },
    { given: 'Niki', family: 'Parmar' }
  ],
  year: 2017,
  bibType: 'inproceedings',
  venue: 'Advances in Neural Information Processing Systems 30',
  doi: '10.5555/3295222.3295349'
};

describe('scoring', () => {
  it('scores an exact match as strong', () => {
    const s = scoreCandidate(entry, real);
    expect(s.titleSim).toBe(1);
    expect(s.authorSim).toBe(1);
    expect(verdictFor(s)).toBe('strong');
  });

  it('flags missing authors and unrelated titles', () => {
    const wrong = { ...real, title: 'Attention Mechanisms in Graph Networks: A Survey', authors: [{ given: 'A', family: 'Nobody' }], year: 2021 };
    const s = scoreCandidate(entry, wrong);
    expect(s.missingAuthors).toEqual(['Vaswani', 'Shazeer', 'Parmar']);
    expect(verdictFor(s)).not.toBe('strong');
    expect(titleSimilarity('Deep learning', 'Deep residual learning for image recognition')).toBeLessThan(0.6);
  });

  it('dedupes the same record from two sources and ranks it first', () => {
    const fromOA: Candidate = { ...real, sources: ['openalex'], pages: '5998--6008' };
    const ranked = rankCandidates(entry, [{ ...real, doi: undefined, title: 'Something else' }, real, fromOA]);
    expect(ranked[0].candidate.sources).toEqual(['crossref', 'openalex']);
    expect(ranked[0].candidate.pages).toBe('5998--6008');
  });
});

describe('buildCorrectedEntry', () => {
  it('keeps the key and the extra fields, replaces bibliographic ones', () => {
    const text = buildCorrectedEntry(entry, real);
    expect(text.startsWith('@inproceedings{vaswani2017,')).toBe(true);
    expect(text).toContain('title     = {Attention Is All You Need}');
    expect(text).toContain('author    = {Vaswani, Ashish and Shazeer, Noam and Parmar, Niki}');
    expect(text).toContain('booktitle = {Advances in Neural Information Processing Systems 30}');
    expect(text).toContain('note      = {keep me}');
    expect(text).toContain('url       = {https://example.org/paper}');
    const reparsed = parseBibtex(text);
    expect(reparsed.warnings).toEqual([]);
    expect(reparsed.entries[0].fields.doi).toBe('10.5555/3295222.3295349');
  });
});
