# ClinicalTrials.gov Study Data Schema

JSON field paths and shorthand aliases for the `fields=` query parameter on `/api/v2/studies` and `/api/v2/studies/{nctId}`.

## Top-Level Responses

- **Search (`/studies`):** `totalCount` (when `countTotal=true`), `studies[]`, optional `nextPageToken`.
- **Single study (`/studies/{nctId}`):** returns one study object with `protocolSection`, optional `resultsSection`, and boolean `hasResults`.

## Protocol Section Paths & Shorthand Aliases

### Identification Module
- `protocolSection.identificationModule.nctId` (`NCTId`) — Unique trial identifier
- `protocolSection.identificationModule.briefTitle` (`BriefTitle`) — Short public title
- `protocolSection.identificationModule.officialTitle` (`OfficialTitle`) — Full scientific title
- `protocolSection.identificationModule.organization.fullName` (`Organization`) — Sponsoring organization

### Status Module
- `protocolSection.statusModule.overallStatus` (`OverallStatus`) — Recruitment status
- `protocolSection.statusModule.startDateStruct.date` (`StartDate`) — Study start date
- `protocolSection.statusModule.primaryCompletionDateStruct.date` (`PrimaryCompletionDate`)
- `protocolSection.statusModule.completionDateStruct.date` (`CompletionDate`)
- `protocolSection.statusModule.lastUpdatePostDateStruct.date` (`LastUpdatePostDate`)

### Sponsor / Collaborators Module
- `protocolSection.sponsorCollaboratorsModule.leadSponsor.name` (`LeadSponsorName`)

### Description Module
- `protocolSection.descriptionModule.briefSummary` (`BriefSummary`)
- `protocolSection.descriptionModule.detailedDescription` (`DetailedDescription`)

### Conditions Module
- `protocolSection.conditionsModule.conditions` (`ConditionsModule`)
- `protocolSection.conditionsModule.keywords` (`Keywords`)

### Design Module
- `protocolSection.designModule.studyType` (`StudyType`)
- `protocolSection.designModule.phases` (`Phase`)
- `protocolSection.designModule.enrollmentInfo.count` (`EnrollmentCount`)

### Arms & Interventions Module
- `protocolSection.armsInterventionsModule.armGroups` (`ArmGroup`)
- `protocolSection.armsInterventionsModule.interventions` (`ArmsInterventionsModule`)

### Outcomes Module
- `protocolSection.outcomesModule.primaryOutcomes` (`PrimaryOutcome`)
- `protocolSection.outcomesModule.secondaryOutcomes` (`SecondaryOutcome`)

### Eligibility Module
- `protocolSection.eligibilityModule.eligibilityCriteria` (`EligibilityCriteria`)
- `protocolSection.eligibilityModule.sex` (`Sex`) — `ALL`, `MALE`, `FEMALE`
- `protocolSection.eligibilityModule.minimumAge` (`MinimumAge`)
- `protocolSection.eligibilityModule.maximumAge` (`MaximumAge`)
- `protocolSection.eligibilityModule.healthyVolunteers` (`HealthyVolunteers`)
- `protocolSection.eligibilityModule.stdAges` (`StdAge`) — `CHILD`, `ADULT`, `OLDER_ADULT`

### Contacts & Locations Module
- `protocolSection.contactsLocationsModule.centralContacts` (`CentralContact`)
- `protocolSection.contactsLocationsModule.locations` (`LocationFacility`)

## Results Section (When `hasResults` is `true`)

- **Participant Flow Module** — Participant counts per study period
- **Baseline Characteristics Module** — Demographics and baseline data
- **Outcome Measures Module** — Statistical results for primary/secondary outcomes
- **Adverse Events Module** — Serious and other adverse event counts

## Ready-to-Use `fields=` Recipes

| Goal | `fields=` value |
| --- | --- |
| Compact list overview | `NCTId,BriefTitle,OverallStatus,Phase,ConditionsModule` |
| Eligibility criteria | `NCTId,BriefTitle,EligibilityModule` |
| Interventions & arms | `NCTId,BriefTitle,ArmsInterventionsModule` |
| Site locations | `NCTId,ContactsLocationsModule` |
| Outcomes | `NCTId,PrimaryOutcome,SecondaryOutcome` |
| Sponsor info | `NCTId,BriefTitle,LeadSponsorName,Organization` |
| Single-study summary | `NCTId,BriefTitle,OverallStatus,Phase,BriefSummary,ConditionsModule,ArmsInterventionsModule,EligibilityModule` |
