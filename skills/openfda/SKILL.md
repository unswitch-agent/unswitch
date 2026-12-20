---
id: openfda
name: openFDA drug, device & food safety
description: Query official openFDA endpoints for drug labels, recalls, shortages, adverse events, medical devices, and food safety.
category: research
tags:
  - openfda
  - openfda-database
  - fda
  - drug
  - medication
  - recall
  - food-recall
  - device-recall
  - adverse-events
  - label
  - ndc
  - shortages
  - safety
  - health
  - pharma
version: 1.0.0
publisher: unswitch
license: CC-BY-4.0
attribution: Adapted from Google DeepMind Science Skills (CC-BY-4.0 / Apache-2.0)
defaultEnabled: true
requires: []
about: >
  Searches public openFDA REST endpoints for medication labels, NDC lookups,
  drug shortages, adverse-event reports, and drug, device, or food recalls
  using Unswitch's built-in web reading tool—no API key required.
does:
  - Queries official openFDA JSON endpoints across all 8 categories and 28 endpoints via web_fetch
  - Summarizes adverse-event frequencies, recalls, shortages, approvals, and labeling concisely
  - Applies openFDA query gotchas (.exact matching, YYYYMMDD dates, and quoted hyphenated NDCs)
  - Cites exact openFDA URLs and notes report limitations and terms of use
examples:
  - Check the top 10 reported adverse reactions for metformin on openFDA
  - Look up recent Class I food recalls in the United States
  - Find the active label warnings and dosage section for ibuprofen
---
# openFDA Drug, Device & Food Safety

Query the public [openFDA](https://open.fda.gov/) REST API directly using Unswitch's built-in `web_fetch` tool. No API key or external script is required.

## Base URL & Rate Limits

- **Endpoint pattern:** `https://api.fda.gov/{category}/{endpoint}.json`
- **Public keyless limits:** 240 requests/minute, 1,000 requests/day per IP address.
- **Data terms:** Remind the user to check [openFDA API terms and license](https://open.fda.gov/license) when reusing retrieved data.

## Core Rules

1. **Stay compact for `web_fetch` (14,000-char limit):**
   - Prefer `count=<field>.exact` aggregations when asked for top reactions, manufacturers, countries, or breakdowns—the JSON response is very compact.
   - Use small `limit` values: `limit=1`–`2` for verbose `drug/label.json` records; `limit=3`–`5` for `drug/event.json`, `enforcement.json`, `shortages.json`, and `ndc.json`.
   - Narrow with date ranges or specific fields rather than downloading huge pages.
2. **Treat HTTP 404 as zero matches:** openFDA returns HTTP 404 (`NOT_FOUND`) when a valid query matches no records. Do **not** retry the identical URL—relax `.exact`, verify spelling, or try the documented fallback endpoint.
3. **Verify facts from the API:** Never rely on memory for recall numbers, shortage status, NDC codes, or adverse-event counts. Always run an openFDA query.
4. **URL-encode query strings cleanly:** Replace spaces with `+` inside quoted phrases or encode them as `%20`, and encode special characters inside URLs passed to `web_fetch`.
5. **Cite sources & caveats:**
   - Mention that openFDA was used and list the exact query URL(s) fetched.
   - Clearly note that **FAERS/CAERS adverse-event reports are voluntary and unverified—they do not establish causation or incidence rates**.
   - Note that FDA data is informational and not medical advice; direct personal medical questions to a qualified clinician or pharmacist.

## Essential Query Syntax & Gotchas

- **Dates must be `YYYYMMDD`** (never `YYYY-MM-DD`):
  `search=receivedate:[20250101+TO+20251231]`
- **Use `.exact` for multi-word terms and counts:**
  - `search=openfda.brand_name.exact:"ADVIL"`
  - `count=patient.reaction.reactionmeddrapt.exact`
  - If an `.exact` brand search returns 404, retry without `.exact` to see suffixes (e.g., `"TYLENOL Extra Strength"`), then re-query with the full exact name.
- **Always quote hyphenated NDC codes** (an unquoted `-` means boolean `NOT`):
  - Active NDC lookup: `https://api.fda.gov/drug/ndc.json?search=product_ndc:"51285-092"&limit=5`
  - Discontinued NDC fallback (if `drug/ndc.json` returns 404): `https://api.fda.gov/drug/label.json?search="51285-092"&limit=2`
- **Boolean operators:**
  - `AND`: `patient.drug.medicinalproduct:aspirin+AND+serious:1`
  - `OR`: space-separated terms or `+` (`reason_for_recall:salmonella+listeria`)

## Available Categories (28 Endpoints)

| Category | Endpoints |
| --- | --- |
| `drug` | `event`, `label`, `ndc`, `enforcement`, `drugsfda`, `shortages` |
| `device` | `510k`, `classification`, `enforcement`, `event`, `pma`, `recall`, `registrationlisting`, `udi`, `covid19serology` |
| `food` | `enforcement`, `event` |
| `tobacco` | `problem`, `researchpreventionads`, `researchdigitalads`, `researchsmokefree` |
| `other` | `historicaldocument`, `nsde`, `substance`, `unii` |
| `animalandveterinary` | `event` |
| `cosmetic` | `event` |
| `transparency` | `crl` |

## Quick Examples (`web_fetch`)

- **Top 10 reactions for metformin:**
  `https://api.fda.gov/drug/event.json?search=patient.drug.medicinalproduct:metformin&count=patient.reaction.reactionmeddrapt.exact`
- **Recent Class I food recalls:**
  `https://api.fda.gov/food/enforcement.json?search=classification:"Class+I"&sort=recall_initiation_date:desc&limit=5`
- **Current drug shortages:**
  `https://api.fda.gov/drug/shortages.json?search=generic_name:amoxicillin&limit=5`
- **Product label lookup:**
  `https://api.fda.gov/drug/label.json?search=openfda.brand_name.exact:"ADVIL"&limit=1`

## Bundled References

Load these on demand with `load_skill`:
- `references/api-endpoints.md` — Complete list of 28 endpoints, query parameters, date pitfalls, and common field names.
- `references/recipes.md` — Ready-to-use `web_fetch` URL recipes for drugs, NDCs, recalls, devices, food, veterinary, and substances.

## Workflow

1. Pick the matching `{category}/{endpoint}` (check `references/api-endpoints.md` if unsure).
2. Prefer `count=` for top-N breakdowns or small `limit=` for record reads.
3. Fetch the URL with `web_fetch`. On 404, relax `.exact`, quote hyphens, or try the documented fallback endpoint.
4. Present findings concisely, distinguish report counts from causation, and list the openFDA URL(s) used.
