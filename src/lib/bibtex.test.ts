import { describe, expect, it } from 'vitest';
import { latexToText, normalizeForMatch, parseBibtex, protectTitleCase, splitAuthors } from './bibtex';

describe('parseBibtex', () => {
  it('parses braces, quotes, macros, concatenation and comments', () => {
    const text = `
      % a comment with an @ sign: me@example.org
      @string{nips = "Advances in " # "NeurIPS"}
      @comment{ignored @article{nope, title={x}} }
      @Article{key1,
        Title = {A {Nested} Title},
        author = "Doe, Jane and Smith, John",
        journal = nips,
        month = jan,
        year = 2020,
      }
      @misc(key2, title = {Second})
    `;
    const { entries, preambles, warnings } = parseBibtex(text);
    expect(warnings).toEqual([]);
    expect(preambles).toHaveLength(1);
    expect(entries.map(e => e.key)).toEqual(['key1', 'key2']);
    expect(entries[0].type).toBe('article');
    expect(entries[0].fields).toMatchObject({ title: 'A {Nested} Title', journal: 'Advances in NeurIPS', month: 'January', year: '2020' });
    expect(entries[0].fieldOrder).toEqual(['title', 'author', 'journal', 'month', 'year']);
    expect(entries[0].raw.startsWith('@Article{key1')).toBe(true);
    expect(entries[0].raw.endsWith('}')).toBe(true);
  });

  it('skips a broken entry and keeps going', () => {
    const { entries, warnings } = parseBibtex('@article{bad, title = {unclosed}\n @article{good, title={Ok}}');
    expect(entries.map(e => e.key)).toContain('good');
    expect(warnings.length).toBeGreaterThan(0);
  });
});

describe('latexToText', () => {
  it('decodes accents and symbols', () => {
    expect(latexToText('Kaiser, {\\L}ukasz')).toBe('Kaiser, Łukasz');
    expect(latexToText('Schr\\"{o}dinger and G\\"odel and Fran\\c{c}ois and Ren\\\'e')).toBe('Schrödinger and Gödel and François and René');
    expect(latexToText('{BERT}: Pre-training \\& \\emph{fine}-tuning --- a study')).toBe('BERT: Pre-training & fine-tuning — a study');
  });
  it('normalizes for matching', () => {
    expect(normalizeForMatch('{BERT}: Pre-Training of Deep Bidirectional {T}ransformers')).toBe('bert pre training of deep bidirectional transformers');
    expect(normalizeForMatch('Gr\\"{o}{\\ss}e')).toBe('grosse');
  });
});

describe('splitAuthors', () => {
  it('handles both name orders, von parts, braces and others', () => {
    const people = splitAuthors('Doe, Jane and John Smith and Ludwig van Beethoven and {Google Research} and others');
    expect(people).toEqual([
      { given: 'Jane', family: 'Doe' },
      { given: 'John', family: 'Smith' },
      { given: 'Ludwig', family: 'van Beethoven' },
      { given: '', family: 'Google Research' }
    ]);
  });
  it('does not split on "and" inside braces or words', () => {
    expect(splitAuthors('{Barnes and Noble} and Alexander Sand')).toHaveLength(2);
  });
});

describe('protectTitleCase', () => {
  it('braces words with inner capitals and escapes specials', () => {
    expect(protectTitleCase('BERT: Pre-training of Deep Transformers for Q&A on ImageNet')).toBe(
      '{BERT:} Pre-training of Deep Transformers for {Q\\&A} on {ImageNet}'
    );
  });
});
