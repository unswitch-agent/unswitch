# openFDA `web_fetch` Query Recipes

Ready-to-use `GET` URLs for `web_fetch`. Keep `limit` small (`1`–`5`) or use `count=` aggregations to stay inside the 14,000-character response cap.

## Drug Adverse Event Reactions (Top Terms)

```text
https://api.fda.gov/drug/event.json?search=patient.drug.medicinalproduct:metformin&count=patient.reaction.reactionmeddrapt.exact
```

## Drug Indications (Reasons for Use)

```text
https://api.fda.gov/drug/event.json?search=patient.drug.medicinalproduct:metformin&count=patient.drug.drugindication.exact
```

## Route of Administration & Sex Breakdown

```text
https://api.fda.gov/drug/event.json?search=patient.drug.medicinalproduct:aspirin&count=patient.drug.drugadministrationroute.exact
https://api.fda.gov/drug/event.json?search=patient.drug.medicinalproduct:aspirin&count=patient.patientsex
```

## Reports by Country or Date Window

```text
https://api.fda.gov/drug/event.json?search=patient.drug.medicinalproduct:ozempic&count=primarysource.reportercountry.exact
https://api.fda.gov/drug/event.json?search=patient.drug.medicinalproduct:ozempic+AND+serious:1+AND+receivedate:[20250101+TO+20251231]&limit=3
```

## Drug–Drug Co-Occurrence

```text
https://api.fda.gov/drug/event.json?search=patient.drug.openfda.generic_name:METFORMIN+AND+patient.drug.openfda.generic_name:SITAGLIPTIN&limit=2
```

## Drug Label Lookup (Exact Brand & Fallback)

```text
https://api.fda.gov/drug/label.json?search=openfda.brand_name.exact:"ADVIL"&limit=1
https://api.fda.gov/drug/label.json?search=openfda.generic_name:"ibuprofen"&limit=1
```

## NDC Lookup (Active & Discontinued)

Always quote hyphenated NDC codes so `-` is not parsed as boolean `NOT`. If `drug/ndc.json` returns HTTP 404 (discontinued product), retry against `drug/label.json`:

```text
https://api.fda.gov/drug/ndc.json?search=product_ndc:"51285-092"&limit=5
https://api.fda.gov/drug/label.json?search="51285-092"&limit=2
```

## NDCs by Manufacturer

```text
https://api.fda.gov/drug/ndc.json?search=openfda.manufacturer_name:pfizer&limit=5
```

## Drug & Food Recalls

```text
https://api.fda.gov/food/enforcement.json?search=classification:"Class+I"&sort=recall_initiation_date:desc&limit=5
https://api.fda.gov/food/enforcement.json?search=reason_for_recall:salmonella&sort=recall_initiation_date:desc&limit=5
https://api.fda.gov/drug/enforcement.json?count=voluntary_mandated.exact
```

## Drug Shortages

```text
https://api.fda.gov/drug/shortages.json?search=generic_name:amoxicillin&limit=5
```

## Medical Device Recalls & Adverse Events

```text
https://api.fda.gov/device/recall.json?sort=event_date_initiated:desc&limit=3
https://api.fda.gov/device/event.json?search=device.generic_name:insulin+pump&limit=3
```

## Food & Cosmetic Adverse Events

```text
https://api.fda.gov/food/event.json?limit=3
https://api.fda.gov/cosmetic/event.json?limit=3
```

## Animal & Veterinary Adverse Events

```text
https://api.fda.gov/animalandveterinary/event.json?search=animal.species:Dog&limit=3
```

## Substance / UNII & Historical FDA Documents

```text
https://api.fda.gov/other/unii.json?search=preferred_term:CAFFEINE&limit=3
https://api.fda.gov/other/historicaldocument.json?search=text:penicillin&limit=3
```
