---
id: clinical-trials
name: ClinicalTrials.gov search
description: Search ClinicalTrials.gov v2 for recruiting trials, eligibility criteria, phases, locations, sponsors, and study details.
category: research
tags:
  - clinical-trials
  - clinical-trials-database
  - clinicaltrials
  - nct
  - trials
  - recruiting
  - eligibility
  - phase
  - medical
  - health
  - research
  - studies
  - pharma
version: 1.0.0
publisher: unswitch
license: CC-BY-4.0
attribution: Adapted from Google DeepMind Science Skills (CC-BY-4.0 / Apache-2.0)
defaultEnabled: true
requires: []
about: >
  Queries the public ClinicalTrials.gov REST API v2 to discover clinical
  studies, filter by condition, intervention, status, phase, age, or location,
  and inspect eligibility criteria and protocol summaries—no API key required.
does:
  - Searches recruiting and completed trials via ClinicalTrials.gov API v2 using web_fetch
  - Checks total matching counts before paging through compact field-projected study lists
  - Retrieves single-study summaries and eligibility/inclusion criteria by NCT ID
  - Links every cited study to ClinicalTrials.gov and never invents NCT IDs or criteria
examples:
  - Find recruiting Phase 3 clinical trials for cystic fibrosis in children
  - Show the eligibility criteria for NCT04886804
  - Count recruiting diabetes trials located in New York
---
# ClinicalTrials.gov Search

Query the public [ClinicalTrials.gov](https://clinicaltrials.gov/) REST API v2 directly with Unswitch's built-in `web_fetch` tool. No API key or external script is needed.

## Base URL

- **Search studies:** `https://clinicaltrials.gov/api/v2/studies`
- **Single study:** `https://clinicaltrials.gov/api/v2/studies/{NCTId}`

## Core Rules

1. **Always pass `fields=`** — Full study JSON records can exceed `web_fetch`'s 14,000-character limit. Project only the fields you need (for example `NCTId,BriefTitle,OverallStatus,Phase`).
2. **Count first on broad searches:** Use `countTotal=true&pageSize=0` to check volume before fetching study records.
3. **Keep pages small:** Use `pageSize=5`–`15`. When `nextPageToken` appears, pass it verbatim as `pageToken=` to fetch the next page.
4. **Trust API filters:** Filter server-side with `filter.overallStatus` and `filter.advanced` (Essie syntax) instead of fetching broad lists and filtering manually.
5. **No fabrication & clear sourcing:**
   - Never invent NCT IDs, recruitment statuses, or eligibility rules.
   - Mention that ClinicalTrials.gov was used and link every cited study as `https://clinicaltrials.gov/study/<NCTId>`.
   - Remind users to check terms at `https://clinicaltrials.gov/` and confirm trial eligibility and medical suitability with a qualified clinician.

## Common `web_fetch` Examples

URL-encode spaces as `%20` (or `+`) and brackets/commas safely.

### 1. Count Matching Studies
```text
https://clinicaltrials.gov/api/v2/studies?query.cond=cystic%20fibrosis&filter.overallStatus=RECRUITING&filter.advanced=AREA%5BPhase%5DPHASE3%20AND%20AREA%5BStdAge%5DCHILD&countTotal=true&pageSize=0
```

### 2. Search with Compact Fields
```text
https://clinicaltrials.gov/api/v2/studies?query.cond=cystic%20fibrosis&filter.overallStatus=RECRUITING&filter.advanced=AREA%5BPhase%5DPHASE3%20AND%20AREA%5BStdAge%5DCHILD&fields=NCTId,BriefTitle,OverallStatus,Phase&pageSize=10&countTotal=true
```

### 3. Single Study Summary by NCT ID
```text
https://clinicaltrials.gov/api/v2/studies/NCT04886804?fields=NCTId,BriefTitle,OverallStatus,Phase,BriefSummary,ConditionsModule,ArmsInterventionsModule,EligibilityModule
```

### 4. Eligibility Criteria Only
```text
https://clinicaltrials.gov/api/v2/studies/NCT04886804?fields=NCTId,BriefTitle,EligibilityModule
```

### 5. Filter by Geography or Sponsor
- **City / country:** `filter.advanced=AREA[LocationCity]New%20York` or `AREA[LocationCountry]United%20States`
- **Sponsor:** `filter.advanced=AREA[LeadSponsorName]National%20Cancer%20Institute` (or `query.spons=` for ranked search)
- **Enrollment / date range:** `filter.advanced=AREA[LocationCountry]United%20States%20AND%20AREA[EnrollmentCount]RANGE[500,MAX]`

## Bundled References

Load these on demand with `load_skill`:
- `references/api-reference.md` — Endpoints, `query.*` / `filter.*` / control parameters, valid enums, and Essie expression syntax.
- `references/studies-schema.md` — JSON schema paths, shorthand `fields=` aliases, and ready-to-use projection recipes.

## Workflow

1. For open-ended requests, start with `countTotal=true&pageSize=0` to gauge result volume.
2. Fetch 5–15 matching trials with the smallest `fields=` list that answers the question.
3. For trials the user wants to inspect deeply, fetch `/studies/{NCTId}` with `EligibilityModule`, `ContactsLocationsModule`, or `PrimaryOutcome,SecondaryOutcome`.
4. Summarize status, phase, key interventions/eligibility, and include `https://clinicaltrials.gov/study/<NCTId>` links.
