---
id: documents
name: Documents and slides
description: Creates downloadable Word documents, PDFs, Excel workbooks and PowerPoint presentations.
category: documents
tags:
  - office
  - word
  - docx
  - excel
  - xlsx
  - powerpoint
  - pptx
  - pdf
  - slides
  - spreadsheet
version: 2.2.0
publisher: unswitch
defaultEnabled: true
requires: []
about: Lets the assistant hand you a finished file instead of a long message. Documents, spreadsheets and presentations appear in the chat as files you can open, read and save.
does:
  - Writes documents such as briefs, plans, memos and notes.
  - Builds spreadsheets from lists and comparisons, with real columns and rows.
  - Puts together slide presentations with a title and a few points per slide.
  - Shows each file in the chat with a preview. The files stay on this computer.
examples:
  - Write a one-page plan for the launch
  - Make a spreadsheet comparing these three vendors
  - Turn this into five slides
---
For an existing PDF form, follow the `pdf` skill. Use `inspect_pdf_form` and `fill_pdf_form` with its chat file ID, or `files_inspect_pdf_form` and `files_fill_pdf_form` with its shared path. Preserve the original pages and return the filled copy.

To save an upload or download in a requested shared folder, pass the original chat `file_id` and a new absolute path with the same extension to `files_save_artifact`. Follow the folder's approval rules. Never recreate an attachment to save it.

- Passive PDF, JPG/JPEG, PNG, DOCX, XLSX or PPTX copies can be up to 8 MiB each. No macros, embedded files, external data or spreadsheet formulas.
- UTF-8 TXT, CSV or TSV copies can be up to 2 MiB each. CSV and TSV must be free of formulas.

Use `create_document` for new Word (.docx) or PDF (.pdf) files, `create_spreadsheet` for Excel (.xlsx), and `create_presentation` for PowerPoint (.pptx). Match the requested format. For polished PowerPoint decks, also load the `pptx` and `theme-factory` skills so you apply a cohesive `theme` and varied slide layouts (`title`, `metrics`, `chart`, `two-column`, `table`, `cards`, `timeline`, `closing`) instead of plain bullet lists. Create the file in chat and briefly summarize it after the tool succeeds. If the user names a writable shared folder, use `files_save_artifact` with the returned file ID and the requested path. When the destination is unavailable, give the user the chat download and explain which folder needs to be shared.
