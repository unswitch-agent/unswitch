/** How long a browser may take to send a request. A phone on a slow connection needs minutes for a large file. */
export const MAX_UPLOAD_MS = 30 * 60_000;
export const MAX_CONNECTOR_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_EMAIL_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export function downloadName(value: string): string {
  const safe = value.replace(/[\\/<>:"|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "_").replace(/[\ud800-\udfff]/gu, "_").trim().replace(/^\.+/, "");
  return Array.from(safe).slice(0, 180).join("") || "attachment";
}
