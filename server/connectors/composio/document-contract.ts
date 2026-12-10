// Field shapes for the Docs and Slides requests reviewed for ordinary edit or delete access.
// Google Discovery v1, revision 20261118 for both services. To update, review changes against
// https://docs.googleapis.com/$discovery/rest?version=v1 and https://slides.googleapis.com/$discovery/rest?version=v1.
// The object names reference types in the same service. Primitive names and [] follow TypeScript.
import { matchesFields, type Fields, type Shapes } from "./field-shapes.ts";

type DocumentAction = { kind: "write" | "delete"; fields: Fields } | "remote";
const edit = (fields: Fields): DocumentAction => ({ kind: "write", fields });
const remove = (fields: Fields): DocumentAction => ({ kind: "delete", fields });

const docsActions: Record<string, DocumentAction> = {
  addDocumentTab: edit({ tabProperties: "TabProperties" }),
  createFooter: edit({ sectionBreakLocation: "Location", type: "string" }),
  createFootnote: edit({ endOfSegmentLocation: "EndOfSegmentLocation", location: "Location" }),
  createHeader: edit({ sectionBreakLocation: "Location", type: "string" }),
  createNamedRange: edit({ name: "string", range: "Range" }),
  createParagraphBullets: edit({ bulletPreset: "string", range: "Range" }),
  deleteContentRange: remove({ range: "Range" }),
  deleteFooter: remove({ footerId: "string", tabId: "string" }),
  deleteHeader: remove({ headerId: "string", tabId: "string" }),
  deleteNamedRange: remove({ name: "string", namedRangeId: "string", tabsCriteria: "TabsCriteria" }),
  deleteParagraphBullets: remove({ range: "Range" }),
  deletePositionedObject: remove({ objectId: "string", tabId: "string" }),
  deleteTab: remove({ tabId: "string" }),
  deleteTableColumn: remove({ tableCellLocation: "TableCellLocation" }),
  deleteTableRow: remove({ tableCellLocation: "TableCellLocation" }),
  insertPageBreak: edit({ endOfSegmentLocation: "EndOfSegmentLocation", location: "Location" }),
  insertSectionBreak: edit({ endOfSegmentLocation: "EndOfSegmentLocation", location: "Location", sectionType: "string" }),
  insertTable: edit({ columns: "integer", endOfSegmentLocation: "EndOfSegmentLocation", location: "Location", rows: "integer" }),
  insertTableColumn: edit({ insertRight: "boolean", tableCellLocation: "TableCellLocation" }),
  insertTableRow: edit({ insertBelow: "boolean", tableCellLocation: "TableCellLocation" }),
  insertText: edit({ endOfSegmentLocation: "EndOfSegmentLocation", location: "Location", text: "string" }),
  mergeTableCells: edit({ tableRange: "TableRange" }),
  pinTableHeaderRows: edit({ pinnedHeaderRowsCount: "integer", tableStartLocation: "Location" }),
  replaceAllText: edit({ containsText: "SubstringMatchCriteria", replaceText: "replacementText", tabsCriteria: "TabsCriteria" }),
  replaceNamedRangeContent: edit({ namedRangeId: "string", namedRangeName: "string", tabsCriteria: "TabsCriteria", text: "replacementText" }),
  unmergeTableCells: edit({ tableRange: "TableRange" }),
  updateDocumentStyle: edit({ documentStyle: "DocumentStyle", fields: "string", tabId: "string" }),
  updateDocumentTabProperties: edit({ fields: "string", tabProperties: "TabProperties" }),
  updateParagraphStyle: edit({ fields: "string", paragraphStyle: "ParagraphStyle", range: "Range" }),
  updateSectionStyle: edit({ fields: "string", range: "Range", sectionStyle: "SectionStyle" }),
  updateTableCellStyle: edit({ fields: "string", tableCellStyle: "TableCellStyle", tableRange: "TableRange", tableStartLocation: "Location" }),
  updateTableColumnProperties: edit({ columnIndices: "integer[]", fields: "string", tableColumnProperties: "TableColumnProperties", tableStartLocation: "Location" }),
  updateTableRowStyle: edit({ fields: "string", rowIndices: "integer[]", tableRowStyle: "TableRowStyle", tableStartLocation: "Location" }),
  updateTextStyle: edit({ fields: "string", range: "Range", textStyle: "TextStyle" }),
  insertInlineImage: "remote",
};

const docsTypes: Shapes = {
  Background: { color: "OptionalColor" },
  BookmarkLink: { id: "string", tabId: "string" },
  Color: { rgbColor: "RgbColor" },
  Dimension: { magnitude: "number", unit: "string" },
  DocumentFormat: { documentMode: "string" },
  DocumentStyle: { background: "Background", defaultFooterId: "string", defaultHeaderId: "string", documentFormat: "DocumentFormat", evenPageFooterId: "string", evenPageHeaderId: "string", firstPageFooterId: "string", firstPageHeaderId: "string", flipPageOrientation: "boolean", marginBottom: "Dimension", marginFooter: "Dimension", marginHeader: "Dimension", marginLeft: "Dimension", marginRight: "Dimension", marginTop: "Dimension", pageNumberStart: "integer", pageSize: "Size", useCustomHeaderFooterMargins: "boolean", useEvenPageHeaderFooter: "boolean", useFirstPageHeaderFooter: "boolean" },
  EndOfSegmentLocation: { segmentId: "string", tabId: "string" },
  HeadingLink: { id: "string", tabId: "string" },
  Link: { bookmark: "BookmarkLink", bookmarkId: "string", heading: "HeadingLink", headingId: "string", tabId: "string", url: "string" },
  Location: { index: "integer", segmentId: "string", tabId: "string" },
  OptionalColor: { color: "Color" },
  ParagraphBorder: { color: "OptionalColor", dashStyle: "string", padding: "Dimension", width: "Dimension" },
  ParagraphStyle: { alignment: "string", avoidWidowAndOrphan: "boolean", borderBetween: "ParagraphBorder", borderBottom: "ParagraphBorder", borderLeft: "ParagraphBorder", borderRight: "ParagraphBorder", borderTop: "ParagraphBorder", direction: "string", headingId: "string", indentEnd: "Dimension", indentFirstLine: "Dimension", indentStart: "Dimension", keepLinesTogether: "boolean", keepWithNext: "boolean", lineSpacing: "number", namedStyleType: "string", pageBreakBefore: "boolean", shading: "Shading", spaceAbove: "Dimension", spaceBelow: "Dimension", spacingMode: "string", tabStops: "TabStop[]" },
  Range: { endIndex: "integer", segmentId: "string", startIndex: "integer", tabId: "string" },
  RgbColor: { blue: "number", green: "number", red: "number" },
  SectionColumnProperties: { paddingEnd: "Dimension", width: "Dimension" },
  SectionStyle: { columnProperties: "SectionColumnProperties[]", columnSeparatorStyle: "string", contentDirection: "string", defaultFooterId: "string", defaultHeaderId: "string", evenPageFooterId: "string", evenPageHeaderId: "string", firstPageFooterId: "string", firstPageHeaderId: "string", flipPageOrientation: "boolean", marginBottom: "Dimension", marginFooter: "Dimension", marginHeader: "Dimension", marginLeft: "Dimension", marginRight: "Dimension", marginTop: "Dimension", pageNumberStart: "integer", sectionType: "string", useFirstPageHeaderFooter: "boolean" },
  Shading: { backgroundColor: "OptionalColor" },
  Size: { height: "Dimension", width: "Dimension" },
  SubstringMatchCriteria: { matchCase: "boolean", searchByRegex: "boolean", text: "string" },
  TabProperties: { iconEmoji: "string", index: "integer", nestingLevel: "integer", parentTabId: "string", tabId: "string", title: "string" },
  TabStop: { alignment: "string", offset: "Dimension" },
  TableCellBorder: { color: "OptionalColor", dashStyle: "string", width: "Dimension" },
  TableCellLocation: { columnIndex: "integer", rowIndex: "integer", tableStartLocation: "Location" },
  TableCellStyle: { backgroundColor: "OptionalColor", borderBottom: "TableCellBorder", borderLeft: "TableCellBorder", borderRight: "TableCellBorder", borderTop: "TableCellBorder", columnSpan: "integer", contentAlignment: "string", paddingBottom: "Dimension", paddingLeft: "Dimension", paddingRight: "Dimension", paddingTop: "Dimension", rowSpan: "integer" },
  TableColumnProperties: { width: "Dimension", widthType: "string" },
  TableRange: { columnSpan: "integer", rowSpan: "integer", tableCellLocation: "TableCellLocation" },
  TableRowStyle: { minRowHeight: "Dimension", preventOverflow: "boolean", tableHeader: "boolean" },
  TabsCriteria: { tabIds: "string[]" },
  TextStyle: { backgroundColor: "OptionalColor", baselineOffset: "string", bold: "boolean", fontSize: "Dimension", foregroundColor: "OptionalColor", italic: "boolean", link: "Link", smallCaps: "boolean", strikethrough: "boolean", underline: "boolean", weightedFontFamily: "WeightedFontFamily" },
  WeightedFontFamily: { fontFamily: "string", weight: "integer" },
};

const slidesActions: Record<string, DocumentAction> = {
  createLine: edit({ category: "string", elementProperties: "PageElementProperties", lineCategory: "string", objectId: "string" }),
  createShape: edit({ elementProperties: "PageElementProperties", objectId: "string", shapeType: "string" }),
  createSlide: edit({ insertionIndex: "integer", objectId: "string", placeholderIdMappings: "LayoutPlaceholderIdMapping[]", slideLayoutReference: "LayoutReference" }),
  createTable: edit({ columns: "integer", elementProperties: "PageElementProperties", objectId: "string", rows: "integer" }),
  deleteObject: remove({ objectId: "string" }),
  deleteParagraphBullets: remove({ cellLocation: "TableCellLocation", objectId: "string", textRange: "Range" }),
  deleteTableColumn: remove({ cellLocation: "TableCellLocation", tableObjectId: "string" }),
  deleteTableRow: remove({ cellLocation: "TableCellLocation", tableObjectId: "string" }),
  deleteText: remove({ cellLocation: "TableCellLocation", objectId: "string", textRange: "Range" }),
  duplicateObject: edit({ objectId: "string", objectIds: "map:string" }),
  insertTableColumns: edit({ cellLocation: "TableCellLocation", insertRight: "boolean", number: "integer", tableObjectId: "string" }),
  insertTableRows: edit({ cellLocation: "TableCellLocation", insertBelow: "boolean", number: "integer", tableObjectId: "string" }),
  insertText: edit({ cellLocation: "TableCellLocation", insertionIndex: "integer", objectId: "string", text: "string" }),
  replaceAllText: edit({ containsText: "SubstringMatchCriteria", pageObjectIds: "string[]", replaceText: "replacementText" }),
  updatePageElementAltText: edit({ description: "string", objectId: "string", title: "string" }),
  updatePageElementTransform: edit({ applyMode: "string", objectId: "string", transform: "AffineTransform" }),
  updatePageProperties: edit({ fields: "string", objectId: "string", pageProperties: "PageProperties" }),
  updateParagraphStyle: edit({ cellLocation: "TableCellLocation", fields: "string", objectId: "string", style: "ParagraphStyle", textRange: "Range" }),
  updateShapeProperties: edit({ fields: "string", objectId: "string", shapeProperties: "ShapeProperties" }),
  updateSlidesPosition: edit({ insertionIndex: "integer", slideObjectIds: "string[]" }),
  updateTableCellProperties: edit({ fields: "string", objectId: "string", tableCellProperties: "TableCellProperties", tableRange: "TableRange" }),
  updateTableColumnProperties: edit({ columnIndices: "integer[]", fields: "string", objectId: "string", tableColumnProperties: "TableColumnProperties" }),
  updateTableRowProperties: edit({ fields: "string", objectId: "string", rowIndices: "integer[]", tableRowProperties: "TableRowProperties" }),
  updateTextStyle: edit({ cellLocation: "TableCellLocation", fields: "string", objectId: "string", style: "TextStyle", textRange: "Range" }),
  createImage: "remote",
  replaceImage: "remote",
  replaceAllShapesWithImage: "remote",
  createVideo: "remote",
  createSheetsChart: "remote",
};

const slidesTypes: Shapes = {
  AffineTransform: { scaleX: "number", scaleY: "number", shearX: "number", shearY: "number", translateX: "number", translateY: "number", unit: "string" },
  Autofit: { autofitType: "string", fontScale: "number", lineSpacingReduction: "number" },
  ColorScheme: { colors: "ThemeColorPair[]" },
  Dimension: { magnitude: "number", unit: "string" },
  LayoutPlaceholderIdMapping: { layoutPlaceholder: "Placeholder", layoutPlaceholderObjectId: "string", objectId: "string" },
  LayoutReference: { layoutId: "string", predefinedLayout: "string" },
  Link: { pageObjectId: "string", relativeLink: "string", slideIndex: "integer", url: "string" },
  OpaqueColor: { rgbColor: "RgbColor", themeColor: "string" },
  OptionalColor: { opaqueColor: "OpaqueColor" },
  Outline: { dashStyle: "string", outlineFill: "OutlineFill", propertyState: "string", weight: "Dimension" },
  OutlineFill: { solidFill: "SolidFill" },
  PageBackgroundFill: { propertyState: "string", solidFill: "SolidFill", stretchedPictureFill: "providerFetch" },
  PageElementProperties: { pageObjectId: "string", size: "Size", transform: "AffineTransform" },
  PageProperties: { colorScheme: "ColorScheme", pageBackgroundFill: "PageBackgroundFill" },
  ParagraphStyle: { alignment: "string", direction: "string", indentEnd: "Dimension", indentFirstLine: "Dimension", indentStart: "Dimension", lineSpacing: "number", spaceAbove: "Dimension", spaceBelow: "Dimension", spacingMode: "string" },
  Placeholder: { index: "integer", parentObjectId: "string", type: "string" },
  Range: { endIndex: "integer", startIndex: "integer", type: "string" },
  RgbColor: { blue: "number", green: "number", red: "number" },
  Shadow: { alignment: "string", alpha: "number", blurRadius: "Dimension", color: "OpaqueColor", propertyState: "string", rotateWithShape: "boolean", transform: "AffineTransform", type: "string" },
  ShapeBackgroundFill: { propertyState: "string", solidFill: "SolidFill" },
  ShapeProperties: { autofit: "Autofit", contentAlignment: "string", link: "Link", outline: "Outline", shadow: "Shadow", shapeBackgroundFill: "ShapeBackgroundFill" },
  Size: { height: "Dimension", width: "Dimension" },
  SolidFill: { alpha: "number", color: "OpaqueColor" },
  SubstringMatchCriteria: { matchCase: "boolean", searchByRegex: "boolean", text: "string" },
  TableCellBackgroundFill: { propertyState: "string", solidFill: "SolidFill" },
  TableCellLocation: { columnIndex: "integer", rowIndex: "integer" },
  TableCellProperties: { contentAlignment: "string", tableCellBackgroundFill: "TableCellBackgroundFill" },
  TableColumnProperties: { columnWidth: "Dimension" },
  TableRange: { columnSpan: "integer", location: "TableCellLocation", rowSpan: "integer" },
  TableRowProperties: { minRowHeight: "Dimension" },
  TextStyle: { backgroundColor: "OptionalColor", baselineOffset: "string", bold: "boolean", fontFamily: "string", fontSize: "Dimension", foregroundColor: "OptionalColor", italic: "boolean", link: "Link", smallCaps: "boolean", strikethrough: "boolean", underline: "boolean", weightedFontFamily: "WeightedFontFamily" },
  ThemeColorPair: { color: "RgbColor", type: "string" },
  WeightedFontFamily: { fontFamily: "string", weight: "integer" },
};

/** Classify every member and field, even when another member needs individual review. */
export function documentBatchPolicy(slug: string, args: Record<string, unknown>) {
  const slides = slug === "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE";
  if (!slides && slug !== "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT") return;
  const members = slides ? args.requests : args.edit_docs;
  const fields = slides ? ["presentationId", "writeControl", "requests"] : ["document_id", "edit_docs"];
  const actions = slides ? slidesActions : docsActions;
  const steps = Array.isArray(members) ? members : [];
  let verified = steps.length > 0 && Object.keys(args).every(k => fields.includes(k));
  let removals = 0;
  let remote = false;
  for (const step of steps) {
    const entries = step && typeof step === "object" && !Array.isArray(step) ? Object.entries(step) : [];
    if (entries.length !== 1) verified = false;
    for (const [key, value] of entries) {
      const action = Object.hasOwn(actions, key) ? actions[key] : undefined;
      if (action === "remote") remote = true;
      if (!action || action === "remote") { verified = false; continue; }
      let removes = action.kind === "delete";
      const classifyField = (type: string, field: unknown) => {
        if (type === "providerFetch" && field !== undefined) { remote = true; return false; }
        if (type === "replacementText") {
          if (field === undefined || typeof field === "string" && !field.trim()) removes = true;
          return field === undefined || typeof field === "string";
        }
      };
      if (!matchesFields(slides ? slidesTypes : docsTypes, action.fields, value, 0, classifyField)) verified = false;
      if (removes) removals++;
    }
  }
  const kind = removals ? "delete" as const : "write" as const;
  return { kind, verified, remote, onlyRemovals: verified && removals === steps.length };
}
