# BibTexVerifier

Verifier for possibly-LLM-generated BibTeX entries. A browser-only web utility: drop a `.bib` file (or paste entries), and every entry is looked up against real publication records and shown next to the closest match, with the differences highlighted.

**You approve every entry yourself.** For each entry you choose to accept the matched record, keep your original, edit it by hand, or remove it; nothing is accepted automatically, not even an exact match. The verified `.bib` can only be downloaded once every entry has a decision. Citation keys are never changed, and `@string` / `@preamble` blocks are kept.

## How it searches

Everything runs client-side. Your file is never uploaded; only the search queries (title, first author, DOI) are sent to these public APIs, which allow browser (CORS) requests:

- [Crossref](https://www.crossref.org/documentation/retrieve-metadata/rest-api/): DOI lookup and bibliographic search
- [OpenAlex](https://docs.openalex.org/): DOI lookup and title search (covers arXiv)
- [Semantic Scholar](https://api.semanticscholar.org/): title search (anonymous calls are often rate limited; an API key helps)

Google Scholar has no API and refuses requests from other sites, so each entry gets a **Search Google Scholar** link for manual checking instead.

Each candidate is scored on title similarity (65%), author family-name overlap (25%) and year (10%), and records found by several sources are merged. Requests are throttled per API with a retry on HTTP 429. Optional settings (saved in the browser only): an e-mail for the Crossref/OpenAlex polite pool, an OpenAlex API key (without one, everyone on an IP shares a small daily quota) and a Semantic Scholar key.

## Development

```bash
npm install
npm run dev
```

Build the static output:

```bash
npm run build
```

Cloudflare Pages settings:

- Build command: `npm run build`
- Build output directory: `dist`

## Tests

```bash
npm run test
```

## Nuage Rocheux

`.github/workflows/publish-nuage-rocheux.yml` builds the tool on every push to `main` and commits `dist/` to `Velythyl/nuagerocheux` under `tool-artifacts/BibTexVerifier/`. It needs a `HUB_TOKEN` secret, and the hub needs a `tools.json` entry with `"slug": "BibTexVerifier"`.
