# PubMed Advanced Search Reference

Use these qualifiers and strategies when constructing `term=` queries for `esearch.fcgi`.

## Field Qualifiers (Search Tags)

Tags are case-insensitive (`term[tag]`):

- **`[tiab]`** — Title and abstract (best for keyword precision).
- **`[ti]`** — Title only.
- **`[mesh]`** — Medical Subject Headings (best for conceptual accuracy).
- **`[majr]`** — MeSH Major Topic (primary focus of the paper).
- **`[sh]`** — MeSH Subheadings (e.g., `"Parkinson disease/genetics"[sh]`, `/therapy`, `/toxicity`, `/drug effects`).
- **`[pt]`** — Publication Type (e.g., `Meta-Analysis`, `Systematic Review`, `Randomized Controlled Trial`, `Clinical Trial`, `Review`).
- **`[dp]` / `[pdat]`** — Publication date (`YYYY/MM/DD:YYYY/MM/DD[dp]` or `"last 6 months"[dp]`).
- **`[crdt]`** — Create date (when the record was first added to PubMed; ideal for tracking new additions).
- **`[edat]`** — Entry date (used for sorting by most recent).
- **`[sb]`** — Subset filters (e.g., `systematic[sb]`, `"free full text"[sb]`, `cancer[sb]`).
- **`[nm]`** — Supplementary Concept (specific chemicals, drugs, rare substances).
- **`[ad]`** — Affiliation (institution, city, or country, e.g., `Stanford[ad]`).
- **`[auid]`** — Author identifier such as ORCID (`0000-0002-1234-5678[auid]`).
- **`[la]`** — Language (e.g., `eng[la]`).
- **`[tw]`** — Text Word (title, abstract, MeSH, subheadings, broad match).
- **`[ta]` / `[journal]`** — NLM journal title abbreviation or ISSN (e.g., `Nature[ta]`).
- **`[doi]`** — Direct DOI lookup (e.g., `10.1016/j.cell.2006.07.024[doi]`).

## Advanced Syntax

- **Proximity search** (available in `[ti]`, `[tiab]`, `[ad]`):
  `"gut microbiome"[tiab:~2]` matches "gut" and "microbiome" with up to 2 words between them.
- **Boolean nesting:** PubMed evaluates left to right; always use parentheses:
  `(Parkinson OR "Dopamine deficiency") AND (Microbiome OR "Gut Flora")`
- **Truncation:** `patholog*` matches pathology, pathologist, pathological. Note that truncation disables Automatic Term Mapping (ATM).
- **Noise exclusion:** Append `NOT "comment"[pt] NOT "editorial"[pt]` when too many letters/editorials appear.

## Evidence-Based Medicine (EBM) Filters

- Systematic reviews: `AND systematic[sb]`
- Clinical trials: `AND "Clinical Trial"[pt]`
- Randomized controlled trials: `AND "Randomized Controlled Trial"[pt]`
- Meta-analyses: `AND "Meta-Analysis"[pt]`
- Open-access full text (for BioC): `AND "pmc open access"[filter]`

## Expert Query Pattern

Combine MeSH concepts with `[tiab]` keywords:

```text
("Parkinson Disease"[mesh] OR "Parkinson's"[tiab]) AND ("Gastrointestinal Microbiome"[mesh] OR "gut microbiome"[tiab:~2])
```

Track updates added since a given date:

```text
Parkinson[tiab] AND 2026/03/01:2026/03/13[crdt]
```

## 6-Step Query Relaxation (When 0 or Few Results Return)

Change strategy after at most 3 failed searches:

1. **Drop field restrictors** (`[ti]`, `[tiab]`, `[pt]`) so terms match body/indexing fields.
2. **Add synonyms with `OR`** — e.g., `("cardiovascular" OR "cardiac" OR "heart") AND ("toxicity" OR "adverse effects" OR "side effects")`.
3. **Use MeSH terms** — e.g., `"CRISPR-Cas Systems"[mesh] AND "Cardiovascular Diseases/chemically induced"[mesh]`.
4. **Remove the weakest constraint** (widen date range or drop an overly narrow tissue/setting term).
5. **Avoid over-quoting** — double quotes require exact contiguous order and disable ATM. Use unquoted words or proximity (`[tiab:~N]`).
6. **Fetch 5 broad abstracts** to adopt the terminology authors actually use.

## Common Nuances

- **ATM (Automatic Term Mapping):** Unquoted `Parkinson` automatically adds `"Parkinson Disease"[mesh]`; quotes or `*` turn ATM off.
- **Interchangeable tags:** `[dp]` = `[pdat]`, `[ta]` = `[journal]`.
- **Language bias:** Most PubMed records are in English; add `eng[la]` when strictly English abstracts are needed.
