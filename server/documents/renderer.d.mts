import type { OfficeSource, OfficeFormat } from "../../shared/office.ts";
export function renderOffice(source: OfficeSource, format: OfficeFormat, author?: string): Promise<Buffer>;
