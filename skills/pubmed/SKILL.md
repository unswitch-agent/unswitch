---
id: pubmed
name: PubMed & PMC biomedical search
description: Search PubMed via NCBI E-utilities for peer-reviewed studies, MeSH queries, abstracts, PMC open-access text, and linked data.
category: research
tags:
  - pubmed
  - pubmed-database
  - ncbi
  - medline
  - pmid
  - mesh
  - biomedical
  - medical
  - literature
  - papers
  - abstracts
  - citations
  - evidence
  - research
  - health
version: 1.0.0
publisher: unswitch
license: CC-BY-4.0
attribution: Adapted from Google DeepMind Science Skills (CC-BY-4.0 / Apache-2.0)
defaultEnabled: true
requires: []
about: >
  Queries PubMed, NCBI E-utilities, and the PMC BioC Open Access API via
  Unswitch's built-in web reading tool to find peer-reviewed studies, read
  abstracts, resolve citations, and explore cross-database links—no API key required.
does:
  - Searches PubMed with field tags, MeSH terms, proximity search, and evidence filters via web_fetch
  - Batches PMIDs for compact JSON summaries and plain-text abstracts within response limits
  - Retrieves PMC Open Access full text (BioC JSON) and cross-database NCBI links (ELink)
  - Verifies medical spelling, resolves raw citations, and cites exact PubMed article URLs
examples:
  - Find recent systematic reviews on intermittent fasting and blood pressure in PubMed
  - Fetch the abstracts for PMIDs 35113657 and 31234568
  - Match this citation to a PubMed ID and check what papers cite it
---
# PubMed & PMC Biomedical Search

Query [PubMed](https://pubmed.ncbi.nlm.nih.gov/) and PubMed Central Open Access through NCBI's public REST APIs using Unswitch's built-in `web_fetch` tool. No API key or external script is required.

## Base URLs & Rate Limits

- **NCBI E-utilities:** `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/`
- **PMC BioC Open Access (JSON):** `https://www.ncbi.nlm.nih.gov/research/bionlp/RESTful/pmcoa.cgi/BioC_json/`
- **Keyless rate limit:** **3 requests/second**. Batch multiple comma-separated PMIDs into a single `esummary` or `efetch` call instead of calling one PMID at a time.

## Core Rules

1. **Stay compact for `web_fetch` (14,000-char cap):**
   - Use `retmax=5`–`10` on `esearch.fcgi`.
   - Batch **5–10 PMIDs** per `esummary.fcgi` call (compact JSON metadata).
   - Batch **3–5 PMIDs** per `efetch.fcgi` call with `rettype=abstract&retmode=text` (plain text avoids XML stripping in `web_fetch`).
2. **Never fabricate identifiers:** Never guess PMIDs, DOIs, or study conclusions. If a PMID returns no title or abstract (dead/unpopulated record), report that honestly instead of guessing neighboring IDs.
3. **Stop exploring after 3–5 varied queries:** If well-crafted queries return zero matches, relax using `references/advanced-search.md`, then conclude no matching papers were found unless asked for exhaustive review.
4. **Cite sources, policies & caveats:**
   - Mention PubMed (`https://pubmed.ncbi.nlm.nih.gov/`) and list exact URLs for every paper used: `https://pubmed.ncbi.nlm.nih.gov/<pmid>/`.
   - Remind users to check [NCBI disclaimer and policies](https://pubmed.ncbi.nlm.nih.gov/disclaimer/) and verify each paper's reuse license.
   - Note that literature summaries are informational and not medical advice.

## Core `web_fetch` Workflow

### 1. Search PMIDs (`esearch.fcgi`, JSON)
```text
https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=BRCA1+AND+cancer&retmax=10&sort=relevance&retmode=json
```

Useful parameters:
- `sort=relevance` (default), `sort=pub_date`, `sort=Author`, `sort=JournalName`, `sort=Title`
- Append `+AND+"systematic+review"[pt]` or `+AND+"meta-analysis"[pt]` or `+AND+"clinical+trial"[pt]`
- Append `+AND+2023/01:2025/12[dp]` for date bounds

### 2. Compact Metadata (`esummary.fcgi`, JSON)
Fetch titles, authors, journal, dates, and article IDs (including DOI/PMCID) for a batch of PMIDs:
```text
https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=35113657,31234568&retmode=json
```

### 3. Plain-Text Abstracts (`efetch.fcgi`, text)
Use `retmode=text` so `web_fetch` preserves structured abstracts cleanly without XML stripping:
```text
https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=35113657,31234568&rettype=abstract&retmode=text
```

### 4. PMC Open-Access Full Text (BioC JSON)
Pre-filter your search with `+AND+"pmc+open+access"[filter]` so you only request articles in the PMC Open Access Subset:
```text
https://www.ncbi.nlm.nih.gov/research/bionlp/RESTful/pmcoa.cgi/BioC_json/35113657/unicode
```
If the article is paywalled, embargoed, or truncated past 14,000 characters, fall back to the `efetch` abstract (or use the `europepmc` skill to share an open-access PDF link).

### 5. Cross-Database Linking (`elink.fcgi`, JSON)
- **Discover linknames:**
  `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/elink.fcgi?dbfrom=pubmed&id=35113657&cmd=acheck&retmode=json`
- **Fetch linked IDs** (e.g., citing papers or linked genes):
  `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/elink.fcgi?dbfrom=pubmed&db=pubmed&id=35113657&linkname=pubmed_pubmed_citedin&retmode=json`
- Resolve returned UIDs with `esummary.fcgi?db=<target_db>&id=<uids>&retmode=json`.

### 6. Spelling & Citation Matching
- **Spelling suggestion:**
  `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/espell.fcgi?db=pubmed&term=alzhimers`
- **Raw citation matcher (`ecitmatch.cgi`):**
  Format: `journal|year|volume|first_page|author_name|key|`
  `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/ecitmatch.cgi?db=pubmed&retmode=xml&bdata=nature|2006||||takahashi+k|ref1|`

## Bundled References

Load these on demand with `load_skill`:
- `references/advanced-search.md` — Field tags, MeSH, proximity search, EBM filters, ATM caveats, and the 6-step query relaxation strategy.
- `references/linking-and-citations.md` — Discover → Filter → Merge ELink workflow, `esummary` fields per NCBI database, and `ecitmatch` tips and fallbacks.
