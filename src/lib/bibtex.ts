// Small, dependency-free BibTeX parser/serializer for the browser.

export type BibEntry = {
  /** Position of the entry in the source file (0-based, entries only). */
  index: number;
  /** Lower-cased entry type, e.g. "article". */
  type: string;
  key: string;
  /** Field values with outer delimiters removed and @string macros resolved. Keys are lower-case. */
  fields: Record<string, string>;
  /** Field names in their original order. */
  fieldOrder: string[];
  /** The entry exactly as it appeared in the input. */
  raw: string;
};

export type ParseResult = {
  entries: BibEntry[];
  /** @string and @preamble blocks, verbatim; kept at the top of the exported file. */
  preambles: string[];
  warnings: string[];
};

const MONTHS: Record<string, string> = {
  jan: 'January', feb: 'February', mar: 'March', apr: 'April', may: 'May', jun: 'June',
  jul: 'July', aug: 'August', sep: 'September', oct: 'October', nov: 'November', dec: 'December'
};

class Cursor {
  pos = 0;
  constructor(readonly text: string) {}
  get done() { return this.pos >= this.text.length; }
  peek() { return this.text[this.pos]; }
  skipWs() {
    while (!this.done && /\s/.test(this.text[this.pos])) this.pos++;
  }
  readIdent(): string {
    const start = this.pos;
    while (!this.done && /[^\s{}(),=#"%]/.test(this.text[this.pos])) this.pos++;
    return this.text.slice(start, this.pos);
  }
  /** Reads a {...} group starting at the opening brace; returns the inner text. */
  readBraced(): string {
    if (this.peek() !== '{') throw new Error(`expected "{" at offset ${this.pos}`);
    let depth = 0;
    const start = this.pos + 1;
    for (; !this.done; this.pos++) {
      const ch = this.text[this.pos];
      if (ch === '\\') { this.pos++; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          this.pos++;
          return this.text.slice(start, this.pos - 1);
        }
      }
    }
    throw new Error('unbalanced braces');
  }
  readQuoted(): string {
    if (this.peek() !== '"') throw new Error(`expected '"' at offset ${this.pos}`);
    this.pos++;
    const start = this.pos;
    let depth = 0;
    for (; !this.done; this.pos++) {
      const ch = this.text[this.pos];
      if (ch === '\\') { this.pos++; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      else if (ch === '"' && depth === 0) {
        this.pos++;
        return this.text.slice(start, this.pos - 1);
      }
    }
    throw new Error('unterminated quoted value');
  }
}

function readValue(cur: Cursor, macros: Record<string, string>): string {
  const parts: string[] = [];
  for (;;) {
    cur.skipWs();
    const ch = cur.peek();
    if (ch === '{') parts.push(cur.readBraced());
    else if (ch === '"') parts.push(cur.readQuoted());
    else {
      const ident = cur.readIdent();
      if (!ident) throw new Error(`expected a value at offset ${cur.pos}`);
      const lower = ident.toLowerCase();
      if (/^\d+$/.test(ident)) parts.push(ident);
      else if (lower in macros) parts.push(macros[lower]);
      else if (lower in MONTHS) parts.push(MONTHS[lower]);
      else parts.push(ident);
    }
    cur.skipWs();
    if (cur.peek() === '#') { cur.pos++; continue; }
    return parts.join('');
  }
}

/** Reads `name = value` pairs until the closing delimiter. */
function readFields(cur: Cursor, close: string, macros: Record<string, string>) {
  const fields: Record<string, string> = {};
  const order: string[] = [];
  for (;;) {
    cur.skipWs();
    if (cur.peek() === ',') { cur.pos++; continue; }
    if (cur.peek() === close) { cur.pos++; return { fields, order }; }
    if (cur.done) throw new Error('entry is not closed');
    const name = cur.readIdent().toLowerCase();
    if (!name) throw new Error(`unexpected character "${cur.peek()}" at offset ${cur.pos}`);
    cur.skipWs();
    if (cur.peek() !== '=') throw new Error(`expected "=" after field "${name}"`);
    cur.pos++;
    const value = readValue(cur, macros);
    if (!(name in fields)) order.push(name);
    fields[name] = value;
  }
}

export function parseBibtex(text: string): ParseResult {
  const cur = new Cursor(text);
  const entries: BibEntry[] = [];
  const preambles: string[] = [];
  const warnings: string[] = [];
  const macros: Record<string, string> = {};

  while (!cur.done) {
    const at = text.indexOf('@', cur.pos);
    if (at < 0) break;
    cur.pos = at + 1;
    const type = cur.readIdent().toLowerCase();
    cur.skipWs();
    const open = cur.peek();
    if (!type || (open !== '{' && open !== '(')) continue; // stray "@", e.g. in an email address
    const close = open === '{' ? '}' : ')';
    const line = text.slice(0, at).split('\n').length;

    try {
      if (type === 'comment') {
        if (open === '{') cur.readBraced();
        else cur.pos = text.indexOf(')', cur.pos) + 1 || text.length;
        continue;
      }
      if (type === 'preamble') {
        cur.pos++;
        readValue(cur, macros);
        cur.skipWs();
        if (cur.peek() !== close) throw new Error('@preamble is not closed');
        cur.pos++;
        preambles.push(text.slice(at, cur.pos));
        continue;
      }
      if (type === 'string') {
        cur.pos++;
        const { fields } = readFields(cur, close, macros);
        Object.assign(macros, fields);
        preambles.push(text.slice(at, cur.pos));
        continue;
      }

      cur.pos++;
      cur.skipWs();
      const keyStart = cur.pos;
      while (!cur.done && cur.peek() !== ',' && cur.peek() !== close && !/\s/.test(cur.peek())) cur.pos++;
      const key = text.slice(keyStart, cur.pos);
      cur.skipWs();
      if (cur.peek() === ',') cur.pos++;
      const { fields, order } = readFields(cur, close, macros);
      entries.push({ index: entries.length, type, key, fields, fieldOrder: order, raw: text.slice(at, cur.pos) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`Line ${line}: could not parse @${type} (${message}); skipped.`);
      cur.pos = at + 1;
    }
  }

  return { entries, preambles, warnings };
}

// ---------------------------------------------------------------------------
// LaTeX -> plain text, for display and matching.

const ACCENTS: Record<string, string> = {
  '"': '̈', "'": '́', '`': '̀', '^': '̂', '~': '̃', '=': '̄', '.': '̇',
  c: '̧', v: '̌', u: '̆', H: '̋', k: '̨', r: '̊', d: '̣', b: '̱'
};

const SYMBOLS: Record<string, string> = {
  ss: 'ß', o: 'ø', O: 'Ø', aa: 'å', AA: 'Å', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', l: 'ł', L: 'Ł', i: 'ı', j: 'ȷ',
  '&': '&', '%': '%', '$': '$', '#': '#', _: '_', '{': '{', '}': '}', textendash: '–', textemdash: '—'
};

export function latexToText(value: string): string {
  let s = value;
  // \href{url}{text} -> text; \url{...} is dropped from prose.
  s = s.replace(/\\href\s*\{[^{}]*\}\s*/g, '').replace(/\\url\s*\{[^{}]*\}/g, '');
  // Accents such as \"{o}, \"o, {\"o}, \c{c}, \c c, \'{\i}
  s = s.replace(
    /\\([`'"^~=.]|[cvuHkrdb](?=[\s{]))\s*(?:\{\s*(\\?[A-Za-z])\s*\}|(\\?[A-Za-z]))/g,
    (_m, acc: string, a?: string, b?: string) => {
      const base = (a ?? b ?? '').replace(/^\\/, '');
      return base + (ACCENTS[acc] ?? '');
    }
  );
  s = s.replace(/\\(ss|aa|AA|ae|AE|oe|OE|o|O|l|L|i|j|textendash|textemdash)(?![A-Za-z])\s?/g, (_m, name: string) => SYMBOLS[name]);
  s = s.replace(/\\([&%$#_{}])/g, (_m, ch: string) => SYMBOLS[ch]);
  s = s.replace(/---/g, '—').replace(/--/g, '–');
  s = s.replace(/\\\\/g, ' ');
  s = s.replace(/\\[A-Za-z]+\s*/g, ''); // formatting commands: drop the command, keep its argument
  s = s.replace(/[{}$]/g, '').replace(/~/g, ' ');
  return s.replace(/\s+/g, ' ').trim().normalize('NFC');
}

/** Lower-case ASCII form for comparisons. */
export function normalizeForMatch(value: string): string {
  return latexToText(value)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ß/g, 'ss').replace(/[øØ]/g, 'o').replace(/[łŁ]/g, 'l').replace(/æ/gi, 'ae').replace(/œ/gi, 'oe').replace(/ı/g, 'i')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// Authors

export type Person = { given: string; family: string };

/** Splits a BibTeX name list on top-level " and ". "others" is dropped. */
export function splitAuthors(value: string): Person[] {
  const names: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (depth === 0 && /\s/.test(ch)) {
      const m = /^\s+and\s+/i.exec(value.slice(i));
      if (m) {
        names.push(value.slice(start, i));
        i += m[0].length - 1;
        start = i + 1;
      }
    }
  }
  names.push(value.slice(start));
  return names
    .map(name => name.replace(/\s+/g, ' ').trim())
    .filter(name => name && name.toLowerCase() !== 'others')
    .map(parseName);
}

function parseName(name: string): Person {
  const commaParts = splitTopLevel(name, ',');
  if (commaParts.length >= 2) {
    // "von Last, First" or "von Last, Jr, First"
    const given = commaParts.length >= 3 ? commaParts[2] : commaParts[1];
    return { family: latexToText(commaParts[0]), given: latexToText(given) };
  }
  const words = splitTopLevel(name, ' ').filter(Boolean);
  if (words.length === 1) return { given: '', family: latexToText(words[0]) };
  // "First von Last": the family name starts at the first lower-case word (von part), else it is the last word.
  let familyStart = words.length - 1;
  for (let i = 1; i < words.length - 1; i++) {
    if (/^[a-z]/.test(latexToText(words[i]))) { familyStart = i; break; }
  }
  return { given: latexToText(words.slice(0, familyStart).join(' ')), family: latexToText(words.slice(familyStart).join(' ')) };
}

function splitTopLevel(value: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of value) {
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    if (ch === sep && depth === 0) { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

export function formatPerson(p: Person): string {
  return p.given ? `${p.given} ${p.family}` : p.family;
}

// ---------------------------------------------------------------------------
// Serialization

/** Escapes a plain-text value so it is safe inside a BibTeX field. */
export function escapeBibValue(value: string): string {
  return value.replace(/\\/g, '').replace(/[{}]/g, '').replace(/([&%#_$])/g, '\\$1');
}

/** Wraps words with inner capitals (BERT, GPT-4, ImageNet) in braces so BibTeX styles keep their case. */
export function protectTitleCase(title: string): string {
  return escapeBibValue(title)
    .split(/(\s+)/)
    .map(word => (/[A-Z]/.test(word.slice(1).replace(/\\./g, '')) ? `{${word}}` : word))
    .join('');
}

export function serializeEntry(type: string, key: string, fields: [string, string][]): string {
  const kept = fields.filter(([, value]) => value.trim() !== '');
  const width = Math.max(0, ...kept.map(([name]) => name.length));
  const body = kept.map(([name, value]) => `  ${name.padEnd(width)} = {${value}}`).join(',\n');
  return `@${type}{${key},\n${body}\n}`;
}
