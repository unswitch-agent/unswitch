# ClinicalTrials.gov API v2 Reference

All endpoints are keyless JSON `GET` calls through `web_fetch` under `https://clinicaltrials.gov/api/v2`.

## Endpoints

- `/studies` — Search and filter studies (paginated list).
- `/studies/{nctId}` — Retrieve a single study by NCT ID.
- `/studies/metadata` — List all available data fields.
- `/studies/enums` — List all enum types and valid values.
- `/studies/search-areas` — List searchable field areas.

## Query Parameters (Ranked Text Search)

- `query.cond` — Condition or disease.
- `query.intr` — Intervention or treatment (drug, device, procedure, etc.).
- `query.term` — General search across text fields (57 fields).
- `query.titles` — Study titles and acronyms.
- `query.locn` — Location text (city, state, country, facility).
- `query.spons` — Sponsor or collaborator name.
- `query.id` — Study identifiers (NCT ID, org study ID).

## Filter Parameters (Exact / Structured Filtering)

- `filter.overallStatus` — Comma-separated recruitment status values.
- `filter.advanced` — Essie expression for structured filtering.
- `filter.ids` — Restrict to specific NCT IDs.
- `filter.geo` — Distance-based geographic filter.

## Control Parameters

- `fields` — Comma-separated field paths or shorthand aliases (always use this to stay compact).
- `pageSize` — Results per page (use `5`–`15` for `web_fetch`, `0` with `countTotal=true` for counts; API max 1,000).
- `pageToken` — Copy `nextPageToken` verbatim from the previous response.
- `countTotal` — Set `true` to include `totalCount`.
- `sort` — `FieldName:asc` or `FieldName:desc` (e.g., `LastUpdatePostDate:desc`, `EnrollmentCount:desc`, `StudyFirstPostDate:desc`, `StartDate:desc`).
- `format` — `json` (default) or `csv`.

## Valid Enum Values

### Recruitment Status (`filter.overallStatus`)
- `RECRUITING` — Currently enrolling participants
- `NOT_YET_RECRUITING` — Approved but not yet enrolling
- `ACTIVE_NOT_RECRUITING` — Ongoing, no longer enrolling
- `ENROLLING_BY_INVITATION` — Enrolling by invitation only
- `COMPLETED` — Study finished
- `SUSPENDED` — Temporarily halted
- `TERMINATED` — Stopped early
- `WITHDRAWN` — Pulled before enrollment

### Phase
`EARLY_PHASE1`, `PHASE1`, `PHASE2`, `PHASE3`, `PHASE4`, `NA`

### Standard Age Group (`StdAge`)
- `CHILD` — Birth to 17 years
- `ADULT` — 18 to 64 years
- `OLDER_ADULT` — 65+ years

### Study Type
`INTERVENTIONAL`, `OBSERVATIONAL`, `EXPANDED_ACCESS`

### Sex
`ALL`, `MALE`, `FEMALE`

## Essie Expression Syntax (`filter.advanced`)

URL-encode `[` as `%5B`, `]` as `%5D`, and spaces as `%20` (or `+`) when passing URLs to `web_fetch`.

### `AREA` Operator
`AREA[FieldName]Value`:
- `AREA[Phase]PHASE3`
- `AREA[StdAge]CHILD`
- `AREA[StudyType]INTERVENTIONAL`
- `AREA[LeadSponsorName]Pfizer`
- `AREA[LocationCountry]United States`
- `AREA[LocationCity]New York`
- `AREA[Sex]FEMALE`

### Boolean Operators
Combine clauses with `AND`, `OR`, `NOT`:
- `AREA[Phase]PHASE3 AND AREA[StdAge]CHILD`
- `AREA[Phase]PHASE2 OR AREA[Phase]PHASE3`
- `NOT AREA[StudyType]OBSERVATIONAL`

### `RANGE` Operator
Filter dates or numbers (`MIN` / `MAX` for open bounds):
- `AREA[StartDate]RANGE[01/01/2023, MAX]`
- `AREA[EnrollmentCount]RANGE[100, 500]`
- `AREA[CompletionDate]RANGE[MIN, 12/31/2025]`

## Pagination

```json
{
  "totalCount": 1234,
  "studies": [...],
  "nextPageToken": "CAo="
}
```

Pass `pageToken=CAo=` to retrieve the next page. The final page omits `nextPageToken`.

## Data Standards

- Dates are structured objects, e.g., `{"date": "2024-03-15", "type": "ACTUAL"}`.
- Descriptive text fields use CommonMark Markdown.
- Enums use standardized uppercase values.
