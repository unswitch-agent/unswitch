# PDF Form Inspection & Filling Reference

When working with a PDF form inside the isolated code sandbox (`run_code`), always inspect the form structure before preparing field values.

## Step 1: Check Whether the PDF Has Fillable AcroForm Fields

```python
from pypdf import PdfReader

reader = PdfReader("/shared/<grant-id>/form.pdf")
fields = reader.get_fields() or {}
if fields:
    print(f"Found {len(fields)} fillable fields:")
    for name, info in fields.items():
        print(name, "| type:", info.get("/FT"), "| value:", info.get("/V"), "| states:", info.get("/_States_"))
else:
    print("No AcroForm fillable fields detected (flat/non-fillable PDF).")
```

## Step 2A: Fillable AcroForm Fields (`pypdf`)

1. Inspect each field's exact name, field type (`/Tx` text, `/Btn` checkbox/radio, `/Ch` choice), and valid button states (e.g., `/Yes`, `/On`, `/Off`).
2. Confirm any sensitive personal/financial values with the user before filling.
3. Populate fields using `writer.append(reader)` and `writer.update_page_form_field_values(writer.pages[page_idx], values, auto_regenerate=False)`.
4. Re-read the output PDF with `PdfReader` to verify every intended field has the expected value and that no active JavaScript/OpenAction triggers were introduced.

## Step 2B: Non-Fillable (Flat) PDF Forms (`pdfplumber` + `reportlab`)

When `reader.get_fields()` is empty:

1. Extract text labels and horizontal lines with `pdfplumber` (`page.extract_words()`, `page.lines`, `page.rects`) to measure exact bounding boxes (`x0`, `top`, `x1`, `bottom` in PDF points).
2. Remember coordinate systems differ:
   - `pdfplumber` uses top-left origin (`top` increases downward).
   - `reportlab` / raw PDF uses bottom-left origin (`y = page_height - top`).
3. Verify bounding boxes do not overlap existing printed labels before generating an overlay page with `reportlab` and merging it onto the base PDF with `pypdf`'s `page.merge_page(overlay_page)`.
4. If the form is a pure raster scan with no text coordinates, tell the user clearly rather than guessing misaligned placements.
