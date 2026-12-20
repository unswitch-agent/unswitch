# openFDA API Endpoints Reference

All requests are read-only JSON `GET` calls through `web_fetch`:

```text
https://api.fda.gov/{category}/{endpoint}.json
```

## Public Rate Limits

- **Without API key (default in Unswitch):** 240 requests/minute, 1,000 requests/day per IP address.
- **Note:** Prefer `count=` aggregations and targeted `search=` filters with small `limit=` values to stay well within both daily quota and `web_fetch`'s 14,000-character limit.

## Query Parameters

### `search`

```text
search=field:term
```

- `search=field:term` — match a single term
- `search=field:term+AND+field:term` — match ALL terms (`AND`)
- `search=field:term+field:term` — match ANY term (`OR`)
- `search=field:[20240101+TO+20241231]` — inclusive date range
- `search=field:"exact+phrase"` — exact phrase matching

### Exact Matching (`.exact`)

Append `.exact` for categorical fields (brand names, reactions, manufacturers, recall classes) to avoid tokenizing multi-word phrases:

```text
search=openfda.brand_name.exact:"TYLENOL"
count=patient.reaction.reactionmeddrapt.exact
```

If an `.exact` brand search returns HTTP 404, retry without `.exact` to discover suffixes such as `"TYLENOL Extra Strength"`, then query again with the exact full name.

### `sort`

```text
sort=field:asc
sort=field:desc
```

### `count`

Aggregates unique values for a field (top 100 returned by default, ordered descending by count):

```text
count=patient.reaction.reactionmeddrapt.exact
```

### Pagination (`limit` & `skip`)

- `limit=N` — records per request (use `1`–`5` for `web_fetch`; API max is 1,000).
- `skip=N` — offset for paging (API max is 25,000).

## Date Format Pitfalls

openFDA requires **`YYYYMMDD`** dates (never ISO 8601):

| Format | Valid? |
| --- | --- |
| `20250101` | Yes |
| `[20250101+TO+20251231]` | Yes |
| `2025-01-01` | No — causes API error |
| `2025/01/01` | No — causes API error |
| `January 1, 2025` | No — causes API error |

## All 28 Endpoints

### Drug (6 endpoints)

| Endpoint | Path | Description |
| --- | --- | --- |
| `event` | `/drug/event.json` | Adverse event reports (FAERS) |
| `label` | `/drug/label.json` | Structured product labeling (SPL) |
| `ndc` | `/drug/ndc.json` | National Drug Code directory (active products) |
| `enforcement` | `/drug/enforcement.json` | Drug recall enforcement reports |
| `drugsfda` | `/drug/drugsfda.json` | FDA drug approvals since 1939 |
| `shortages` | `/drug/shortages.json` | Current and resolved drug shortages |

### Device (9 endpoints)

| Endpoint | Path | Description |
| --- | --- | --- |
| `510k` | `/device/510k.json` | 510(k) premarket clearances |
| `classification` | `/device/classification.json` | Device classification data |
| `enforcement` | `/device/enforcement.json` | Device recall enforcement reports |
| `event` | `/device/event.json` | Adverse event reports (MDR) |
| `pma` | `/device/pma.json` | Premarket approval (Class III) |
| `recall` | `/device/recall.json` | Detailed device recall records |
| `registrationlisting` | `/device/registrationlisting.json` | Facility registrations |
| `udi` | `/device/udi.json` | Unique Device Identifiers (GUDID) |
| `covid19serology` | `/device/covid19serology.json` | COVID-19 antibody test data |

### Food (2 endpoints)

| Endpoint | Path | Description |
| --- | --- | --- |
| `enforcement` | `/food/enforcement.json` | Food recall enforcement reports |
| `event` | `/food/event.json` | CAERS food/supplement adverse event reports |

### Tobacco (4 endpoints)

| Endpoint | Path | Description |
| --- | --- | --- |
| `problem` | `/tobacco/problem.json` | Tobacco product problem reports |
| `researchpreventionads` | `/tobacco/researchpreventionads.json` | Prevention ads research |
| `researchdigitalads` | `/tobacco/researchdigitalads.json` | Digital ads research |
| `researchsmokefree` | `/tobacco/researchsmokefree.json` | Smokefree campaign research |

### Other (4 endpoints)

| Endpoint | Path | Description |
| --- | --- | --- |
| `historicaldocument` | `/other/historicaldocument.json` | Historical FDA press releases (1913–2014) |
| `nsde` | `/other/nsde.json` | NDC SPL data elements |
| `substance` | `/other/substance.json` | Substance molecular data |
| `unii` | `/other/unii.json` | Unique Ingredient Identifiers |

### Animal & Veterinary (1 endpoint)

| Endpoint | Path | Description |
| --- | --- | --- |
| `event` | `/animalandveterinary/event.json` | Animal drug adverse events |

### Cosmetic (1 endpoint)

| Endpoint | Path | Description |
| --- | --- | --- |
| `event` | `/cosmetic/event.json` | Cosmetic adverse event reports |

### Transparency (1 endpoint)

| Endpoint | Path | Description |
| --- | --- | --- |
| `crl` | `/transparency/crl.json` | Complete Response Letters |

## Common Field Names

### Drug Adverse Events (`drug/event`)
- `patient.drug.medicinalproduct` — drug name
- `patient.drug.openfda.generic_name` — standardized generic name
- `patient.drug.drugindication` — reported indication
- `patient.drug.drugadministrationroute` — administration route
- `patient.reaction.reactionmeddrapt` — MedDRA Preferred Term (reaction)
- `patient.patientsex` — patient sex code (`1` male, `2` female)
- `primarysource.reportercountry` — reporter country code
- `serious` — `1` serious, `2` not serious
- `occurcountry` — country code where event occurred
- `receivedate` — date received (`YYYYMMDD`)

### Drug Labeling (`drug/label`)
- `openfda.brand_name` — brand name (prefer `.exact`)
- `openfda.generic_name` — generic name
- `openfda.manufacturer_name` — manufacturer
- `indications_and_usage` — indications section
- `warnings` / `warnings_and_cautions` / `boxed_warning` — warnings
- `dosage_and_administration` — dosage instructions

### Drug Shortages (`drug/shortages`)
- `generic_name` — generic drug name
- `proprietary_name` — brand name
- `status` — shortage status

### Food & Drug Recalls (`*/enforcement`)
- `reason_for_recall` — recall reason
- `classification` — `Class I`, `Class II`, or `Class III`
- `recalling_firm` — company name
- `product_description` — product details
- `recall_initiation_date` — date initiated (`YYYYMMDD`)
- `voluntary_mandated` — voluntary vs. mandated
- `status` — `Ongoing`, `Completed`, `Terminated`

### Device Events (`device/event`)
- `device.generic_name` — generic device name
- `device.brand_name` — brand name
- `device.manufacturer_d_name` — manufacturer
- `mdr_text.text` — event narrative

### Animal & Veterinary Events (`animalandveterinary/event`)
- `animal.species` — species (e.g., `Dog`, `Cat`, `Horse`)
- `animal.breed.breed_component` — breed
- `animal.gender` — gender
- `reaction.veddra_term_name` — VeDDRA reaction term
- `drug.brand_name` — brand name
- `serious_ae` — serious adverse event flag
