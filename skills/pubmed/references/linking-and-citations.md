# PubMed Linking & Citation Matching Reference

Use these patterns with `elink.fcgi`, `esummary.fcgi`, and `ecitmatch.cgi` via `web_fetch`.

## Cross-Database Linking (`elink.fcgi`, JSON)

Follow the **Discover → Filter → Merge** workflow:

1. **Discover** available linknames for a record:
   ```text
   https://eutils.ncbi.nlm.nih.gov/entrez/eutils/elink.fcgi?dbfrom=pubmed&id=35113657&cmd=acheck&retmode=json
   ```
2. **Filter** linknames matching your target database (e.g., `gene`, `protein`, `nuccore`, `pccompound`, `pmc`, `pubmed`).
3. **Merge** when multiple linknames target the same database (for example `pubmed_pccompound` and `pubmed_pccompound_mesh` capture manual curation vs. automated mapping).

### Common Linknames
- `pubmed_pubmed_citedin` — papers citing the source PMID (supports `mindate`/`maxdate` in `YYYY/MM/DD` with `datetype=pdat`).
- `pubmed_gene` — linked NCBI Gene records.
- `pubmed_pccompound` / `pubmed_pccompound_mesh` — linked PubChem compounds.
- `pubmed_nuccore` / `pubmed_protein` — linked nucleotide/protein sequences.
- `pubmed_pmc` — corresponding PubMed Central record.

**Freshness caveat:** Cross-database links (`elink`) can lag publication by weeks to months. For papers published within the last year, empty links are common—check abstract text for accession numbers or CIDs as a fallback.

## Resolving Linked UIDs (`esummary.fcgi`, JSON)

```text
https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=<database>&id=<uid1>,<uid2>&retmode=json
```

Key fields by database:
- **`gene`:** `uid`, `name` (symbol), `description`, `summary`, `organism`, `otheraliases`, `genomicinfo`.
- **`nuccore` / `protein`:** `uid`, `title`, `accessionversion`, `organism`, `slen`, `moltype`, `sourcedb`.
- **`pccompound`:** `uid`, `cid` (PubChem Compound ID), `synonymlist`, `sourcecategorylist`.

## Raw Citation Matching (`ecitmatch.cgi`)

Pipe-delimited format (7 fields, trailing pipe required; only `journal` is required):

```text
journal|year|volume|first_page|author_name|key|
```

Example `web_fetch` URL:
```text
https://eutils.ncbi.nlm.nih.gov/entrez/eutils/ecitmatch.cgi?db=pubmed&retmode=xml&bdata=nature|2006||||takahashi+k|ref1|
```

### Field Tips
- **Highest-value pairs:** `journal + author + year`, or `journal + volume + first_page`.
- **Journal name:** Prefer NLM abbreviations without periods (`n engl j med`, `proc natl acad sci`, `j biol chem`, `jama`). Case-insensitive.
- **First author only:** lowercase last name + first initial, no commas or periods (e.g., `takahashi k`, `smith j`, `van der berg p`).
- **Response:** Plain pipe-delimited text ending in the matched PMID (or `NOT FOUND`).

### When `ecitmatch` Misses
1. **Direct PubMed search:** `esearch.fcgi?db=pubmed&term="Takahashi"+AND+"2006"+AND+"Nature"&retmax=5&retmode=json`
2. **Title search:** `"Induction+of+Pluripotent+Stem+Cells"[ti]`
3. **Drop uncertain fields:** retry without `first_page` or `volume`.
4. **Known DOI:** skip `ecitmatch` and search `10.1016/j.cell.2006.07.024[doi]`.
