---
id: europepmc
name: Europe PMC open-access literature
description: Search Europe PMC for open-access biomedical and life-science papers, abstracts, full text, citations, and references.
category: research
tags:
  - europepmc
  - literature-search-europepmc
  - europe-pmc
  - literature
  - papers
  - research
  - open-access
  - preprints
  - biomedical
  - citations
  - doi
  - pmcid
  - full-text
version: 1.0.0
publisher: unswitch
license: CC-BY-4.0
attribution: Adapted from Google DeepMind Science Skills (CC-BY-4.0 / Apache-2.0)
defaultEnabled: true
requires: []
about: >
  Searches Europe PMC's open-access life-science database (millions of
  abstracts, full-text articles, citations, and bibliographies) through
  Unswitch's built-in web reading tool—no API key required.
does:
  - Searches open-access papers by topic, author, DOI, PMID, journal, or date via web_fetch
  - Enforces the open-access filter (OPEN_ACCESS:y) on every literature query
  - Fetches citation lists, reference lists, and open-access full text by PMCID
  - Links every paper used and reminds users to check individual article licenses
examples:
  - Search Europe PMC for recent open-access reviews on CRISPR base editing
  - Find the top papers citing PMID 34265844 on Europe PMC
  - Look up the abstract and open-access full text link for DOI 10.1038/s41586-021-03819-2
---
# Europe PMC Open-Access Literature

Search and inspect open-access biomedical and life-science literature from [Europe PMC](https://europepmc.org/) directly via Unswitch's built-in `web_fetch` tool. No API key or external script is required.

## Core Rules

1. **Open-access filter (mandatory):** Always include `AND OPEN_ACCESS:y` in every search query. Do not remove or bypass this filter.
2. **Stay within `web_fetch`'s 14,000-char cap:**
   - Use `resultType=lite&pageSize=10` for initial discovery (titles, authors, year, IDs).
   - Use `resultType=core&pageSize=3`–`5` when you need full abstracts and metadata.
   - Note that full-text XML responses longer than 14,000 characters will be truncated by `web_fetch`; provide the direct PDF link (`https://europepmc.org/articles/<PMCID>?pdf=render`) when the user needs the full document.
3. **No fabrication:** Never invent DOIs, PMIDs, PMCIDs, authors, or citation counts. Report empty results honestly.
4. **Cite sources & license reminder:**
   - Mention that Europe PMC (`https://europepmc.org/`) was used and list exact URLs for every paper referenced:
     - PubMed entry: `https://europepmc.org/article/MED/<pmid>`
     - PMC entry: `https://europepmc.org/article/PMC/<pmcid>`
     - DOI link: `https://doi.org/<doi>`
   - Remind users to check each article's own license before reusing or redistributing its text or figures.

## REST Endpoints (`web_fetch`)

Base URL: `https://www.ebi.ac.uk/europepmc/webservices/rest/`

### 1. Search Open-Access Papers (JSON)
```text
https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=(CRISPR+cancer)+AND+OPEN_ACCESS:y&format=json&resultType=core&pageSize=5&cursorMark=*
```

Optional sort parameter:
- `&sort=CITED+desc` — most cited first
- `&sort=P_PDATE_D+desc` — newest publication date first
- `&sort=P_PDATE_D+asc` — oldest publication date first

**Pagination:** Read `nextCursorMark` from the JSON response. URL-encode it and pass it as `cursorMark=<token>` on the next request. Stop when `nextCursorMark` is empty or unchanged.

### 2. Search Syntax Quick Reference

| Pattern | Example |
| --- | --- |
| DOI lookup | `DOI:10.1038/s41586-021-03819-2` |
| PMID lookup | `EXT_ID:34265844+AND+SRC:MED` |
| Author | `AUTH:"Jumper+J"` |
| Title keyword | `TITLE:AlphaFold` |
| Journal | `JOURNAL:Nature` |
| Year | `PUB_YEAR:2025` |
| Date range | `(FIRST_PDATE:[2024-01-01+TO+2025-12-31])` |
| Full text available | `HAS_FT:y` |
| Booleans | `AND`, `OR`, `NOT` (combine with parentheses) |

Always wrap your query and append `+AND+OPEN_ACCESS:y`:
`query=(<your_query>)+AND+OPEN_ACCESS:y`

### 3. Citations List (JSON)
Retrieve papers that cite a given article (`source`: `MED`, `PMC`, `PPR` preprints, or `PAT` patents):
```text
https://www.ebi.ac.uk/europepmc/webservices/rest/MED/34265844/citations?format=json&page=1&pageSize=25
```

### 4. References / Bibliography (JSON)
Retrieve the reference list of a given article:
```text
https://www.ebi.ac.uk/europepmc/webservices/rest/MED/34265844/references?format=json&page=1&pageSize=25
```

### 5. Open-Access Full Text & PDF Link
- **Readable excerpt via `web_fetch`:**
  `https://www.ebi.ac.uk/europepmc/webservices/rest/PMC8371605/fullTextXML`
  (`web_fetch` strips JATS XML markup into readable plain text, capped at 14,000 characters.)
- **Direct PDF link (for user download):**
  `https://europepmc.org/articles/PMC8371605?pdf=render`

Only articles in the Europe PMC Open Access Subset provide `fullTextXML`. If it fails or returns no content, check `isOpenAccess` from `search` and fall back to the abstract.

## Workflow

1. Run a compact `search` query with `+AND+OPEN_ACCESS:y` (`resultType=lite` for scanning, `core` for abstracts).
2. Traverse citations or references if the user asks for foundational or follow-up work.
3. For key papers with a `pmcid`, fetch `fullTextXML` only if an excerpt is needed beyond the abstract, and include the PDF link for full reading.
4. Present findings concisely with article links and a reminder to verify each paper's license.
