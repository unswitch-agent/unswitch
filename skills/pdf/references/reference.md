# PDF Advanced Libraries Reference

Additional sandboxed Python and JavaScript patterns for `run_code`.

## Python: `pdfplumber` Layout & Filtered Extraction

```python
import pdfplumber

with pdfplumber.open("/shared/<grant-id>/report.pdf") as pdf:
    page = pdf.pages[0]
    # Preserve column alignment when reading invoices or financial statements
    print(page.extract_text(layout=True))
    # Custom table settings for borderless tables
    tables = page.extract_tables({"vertical_strategy": "text", "horizontal_strategy": "text"})
```

## Python: Multi-Page Styled Reports (`reportlab.platypus`)

```python
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
from reportlab.lib import colors

doc = SimpleDocTemplate("/work/report.pdf", pagesize=letter, leftMargin=54, rightMargin=54, topMargin=54, bottomMargin=54)
styles = getSampleStyleSheet()
story = [
    Paragraph("Quarterly Summary", styles["Title"]),
    Spacer(1, 12),
    Paragraph("Key metrics for Q3.", styles["Normal"]),
]
table = Table([["Metric", "Q2", "Q3"], ["Revenue", "$1.2M", "$1.5M"]])
table.setStyle(TableStyle([
    ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#1a2332")),
    ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
    ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cccccc")),
]))
story.append(table)
doc.build(story)
```

## JavaScript / Node: `pdf-lib` (MIT)

```javascript
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import fs from "node:fs";

const existing = fs.readFileSync("/shared/<grant-id>/input.pdf");
const pdfDoc = await PDFDocument.load(existing);
const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
const page = pdfDoc.addPage([595, 842]);
page.drawText("Summary Appendix", { x: 50, y: 780, size: 18, font, color: rgb(0.1, 0.14, 0.2) });
fs.writeFileSync("/work/updated.pdf", await pdfDoc.save());
```

## Troubleshooting

- **Encrypted PDFs**: check `reader.is_encrypted`. Never guess passwords; ask the user or handle only user-supplied passwords in memory without logging them.
- **Garbled text / CID fonts**: try `pdfplumber` if `pypdf` produces missing spaces; if both return empty text, the PDF is likely scanned imagery.
- **Large PDFs**: process page ranges in batches (`reader.pages[start:end]`) to stay within memory and output limits.
