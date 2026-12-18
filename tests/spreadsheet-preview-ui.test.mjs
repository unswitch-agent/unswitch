import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { Tooltip } from "radix-ui";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { spreadsheetPreview } from "../server/documents/spreadsheet.mjs";
import { csvCell, OfficePreview, VoiceOffice } from "../src/features/chat/OfficeArtifact.tsx";

it("matches Excel row references in chat and voice and keeps formulas inert in previews and CSV", () => {
  const artifact = spreadsheetPreview({
    kind: "spreadsheet",
    title: "Budget",
    columns: ["Item", "Amount", "Share"],
    rows: [["Materials", "60"], ["Labor", "40"], ["Total"]],
    formulas: [
      { range: "B4", formula: "=SUM(B2:B3)" },
      { range: "C2:C3", formula: "=IFERROR(B{row}/$B$4,0)" },
    ],
  });
  for (const View of [OfficePreview, VoiceOffice]) {
    const html = renderToStaticMarkup(createElement(Tooltip.Provider, null, createElement(View, { artifact })));
    const table = JSDOM.fragment(html).querySelector("table");
    assert.deepEqual([...table.rows].map(row => row.querySelector('th[scope="row"]').textContent), ["1", "2", "3", "4"]);
    assert.equal(table.rows[1].cells[3].textContent, "=IFERROR(B2/$B$4,0)");
    assert.equal(table.rows[2].cells[3].textContent, "=IFERROR(B3/$B$4,0)");
    assert.equal(table.rows[3].cells[2].textContent, "=SUM(B2:B3)");
    assert.equal(table.rows[3].cells[3].textContent, "");
  }
  assert.equal(csvCell(artifact.rows[0][2]), `"'=IFERROR(B2/$B$4,0)"`);
  assert.equal(csvCell(artifact.rows[2][1]), "'=SUM(B2:B3)");
  assert.equal(csvCell("-5"), "-5");
});
