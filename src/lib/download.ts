/** Sanitizes a user-visible title into a safe download filename stem. */
export function safeFilename(title: string, fallback = "download"): string {
  return title.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || fallback;
}

/** Triggers a browser file download for a Blob and revokes the object URL afterwards. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}
