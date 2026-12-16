/** Builds a valid PDF binary with a strict xref table from raw numbered object bodies (1-based). */
export function assemblePdf(objects: string[], trailerExtra = ""): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n%\xff\xff\xff\xff\n", "binary")];
  const offsets: number[] = [0];
  let pos = parts[0]!.length;

  for (let i = 0; i < objects.length; i++) {
    offsets.push(pos);
    const chunk = Buffer.from(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`, "binary");
    parts.push(chunk);
    pos += chunk.length;
  }

  const xrefStart = pos;
  const xrefLines = [`xref`, `0 ${objects.length + 1}`, `0000000000 65535 f `];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n `);
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${trailerExtra} >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  parts.push(Buffer.from(`${xrefLines.join("\n")}\n${trailer}`, "binary"));
  return Buffer.concat(parts);
}
