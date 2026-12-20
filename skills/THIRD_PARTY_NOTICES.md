# Third-Party Notices for Built-in Skills

This directory includes built-in skills adapted from permissively licensed upstream open-source repositories. All adapted skills have been modified for Unswitch's model-agnostic, zero-code, sandboxed architecture (removing executable scripts, vendor-specific instructions, and unsafe host constructs, adding YAML frontmatter metadata, and adding Brazilian Portuguese localization overlays).

---

## 1. Anthropic Skills (`anthropics/skills`)

- **Upstream repository:** https://github.com/anthropics/skills
- **License:** Apache License, Version 2.0
- **Modification notice (Apache 2.0 §4(b)):** All files listed below were adapted by Unswitch to remove executable code and vendor-specific commands, integrate with Unswitch's sandboxed `document-worker` and Gondolin `run_code` tools, add standardized frontmatter and tags, and provide `locales/pt-BR.json` overlays.
- **Included skills (7):**
  - `skills/docx/`
  - `skills/frontend-design/`
  - `skills/internal-comms/` (including `references/`)
  - `skills/pdf/` (including `references/`)
  - `skills/pptx/`
  - `skills/theme-factory/` (including `references/`)
  - `skills/xlsx/`

---

## 2. Anthropic Knowledge Work Plugins (`anthropics/knowledge-work-plugins`)

- **Upstream repository:** https://github.com/anthropics/knowledge-work-plugins
- **License:** Apache License, Version 2.0
- **Modification notice (Apache 2.0 §4(b)):** All files listed below were adapted by Unswitch to be model-agnostic, remove vendor-specific slash commands and `~~placeholder` syntax, align with Unswitch's connection permission and review model, add standardized frontmatter and tags, and provide `locales/pt-BR.json` overlays.
- **Included skills (45):**
  - **Productivity & Comms:** `skills/task-management/`
  - **Finance:** `skills/close-management/`, `skills/financial-statements/`, `skills/journal-entry-prep/`, `skills/reconciliation/`, `skills/variance-analysis/`
  - **Human Resources:** `skills/comp-analysis/`, `skills/draft-offer/`, `skills/interview-prep/`, `skills/onboarding/`, `skills/performance-review/`
  - **Legal:** `skills/compliance-check/`, `skills/legal-brief/`, `skills/legal-risk-assessment/`, `skills/review-contract/`, `skills/triage-nda/`
  - **Marketing:** `skills/brand-review/`, `skills/campaign-plan/`, `skills/content-creation/`, `skills/email-sequence/`, `skills/seo-audit/`
  - **Operations:** `skills/process-doc/`, `skills/risk-assessment/`, `skills/runbook/`, `skills/status-report/`, `skills/vendor-review/`
  - **Product Management:** `skills/competitive-brief/`, `skills/metrics-review/`, `skills/roadmap-update/`, `skills/sprint-planning/`, `skills/synthesize-research/`, `skills/write-spec/`
  - **Sales:** `skills/account-research/`, `skills/call-summary/`, `skills/deal-review/`, `skills/draft-outreach/`, `skills/handle-objection/`, `skills/pipeline-review/`, `skills/sales-call-prep/`
  - **Small Business:** `skills/ap-processor/`, `skills/cash-flow-snapshot/`, `skills/invoice-chase/`, `skills/payroll-prep/`, `skills/proposal-builder/`, `skills/tax-season-organizer/`

---

## 3. Obsidian Skills (`obsidianmd/obsidian-skills`)

- **Upstream repository:** https://github.com/obsidianmd/obsidian-skills
- **Copyright:** Copyright (c) 2026 Steph Ango (@kepano)
- **License:** MIT License
- **Modification notice:** Adapted and generalized by Unswitch to support both Unswitch Built-in Notes and Obsidian vaults via Unswitch's sandboxed `notes_*` tools, removing active script syntax, remote image embeds, and disallowed canvas link nodes per `server/files/rules.mjs`, and adding `locales/pt-BR.json` overlays.
- **Included skills (3):**
  - `skills/json-canvas/` (including `references/`)
  - `skills/notes-databases/` (including `references/`)
  - `skills/notes-markdown/` (including `references/`)

---

## 4. Google DeepMind Science Skills (`google-deepmind/science-skills`)

- **Upstream repository:** https://github.com/google-deepmind/science-skills
- **Copyright:** Copyright 2026 Google LLC
- **License:** Creative Commons Attribution 4.0 International License (`CC-BY-4.0`) for prose and reference materials; Apache License, Version 2.0 (`Apache-2.0`) for software and code.
- **Modification notice:** All files listed below were adapted by Unswitch to remove executable Python/`uv` CLI scripts, `~/.env` credential prompts, workspace `.licenses/` files, and vendor-specific paths; rewritten for Unswitch's zero-code, sandboxed `web_fetch` and personal-skill architecture with standardized YAML frontmatter and `pt-BR` / `bg` locale overlays.
- **Included skills (5):**
  - `skills/workflow-skill-creator/` (including `references/`)
  - `skills/openfda/` (including `references/`)
  - `skills/clinical-trials/` (including `references/`)
  - `skills/europepmc/`
  - `skills/pubmed/` (including `references/`)
- **Third-party API terms references:**
  - openFDA: https://open.fda.gov/apis/ and https://open.fda.gov/license
  - ClinicalTrials.gov: https://clinicaltrials.gov/
  - Europe PMC: https://europepmc.org/
  - PubMed / NCBI: https://pubmed.ncbi.nlm.nih.gov/disclaimer/ and https://www.ncbi.nlm.nih.gov/home/about/policies/

---

## Full License Texts

### Apache License, Version 2.0

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS
```

---

### MIT License (Obsidian Skills)

```text
MIT License

Copyright (c) 2026 Steph Ango (@kepano)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

### Creative Commons Attribution 4.0 International (CC-BY-4.0)

```text
Creative Commons Attribution 4.0 International Public License (CC BY 4.0)

Upstream prose and reference materials adapted from Google DeepMind Science Skills
(https://github.com/google-deepmind/science-skills), Copyright 2026 Google LLC,
are used under the Creative Commons Attribution 4.0 International License.

You are free to share (copy and redistribute the material in any medium or format)
and adapt (remix, transform, and build upon the material for any purpose, even
commercially), provided you give appropriate credit, provide a link to the license,
and indicate if changes were made.

Full license text: https://creativecommons.org/licenses/by/4.0/legalcode
```
