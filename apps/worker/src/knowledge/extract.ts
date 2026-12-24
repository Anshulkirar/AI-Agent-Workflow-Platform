import mammoth from "mammoth";
import { PDFParse } from "pdf-parse";
import * as XLSX from "xlsx";

/** Guards against a small upload that expands into something that exhausts the worker. */
const MAX_UNZIPPED_BYTES = 200 * 1024 * 1024;
const MAX_TEXT_CHARS = 2_000_000;

export type Extracted = { text: string; pages?: number };

/** Total size a zip archive (docx, xlsx) declares it will expand to, from its central directory. */
function unzippedSize(data: Buffer) {
  const end = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("not a zip archive");
  let offset = data.readUInt32LE(end + 16);
  let total = 0;
  for (let entry = data.readUInt16LE(end + 10); entry > 0; entry--) {
    total += data.readUInt32LE(offset + 24);
    offset += 46 + data.readUInt16LE(offset + 28) + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
  }
  return total;
}

async function parse(kind: string, data: Buffer): Promise<Extracted> {
  if (kind === "pdf") {
    const parser = new PDFParse({ data: new Uint8Array(data) });
    try {
      const result = await parser.getText({ pageJoiner: "" });
      return { text: result.text, pages: result.total };
    } finally {
      await parser.destroy();
    }
  }
  if (kind === "docx" || kind === "xlsx") {
    if (unzippedSize(data) > MAX_UNZIPPED_BYTES) throw new Error("expands to more than 200 MB");
    if (kind === "docx") return { text: (await mammoth.extractRawText({ buffer: data })).value };
    const workbook = XLSX.read(data, { type: "buffer" });
    const sheets = workbook.SheetNames.map((name) => {
      const rows = XLSX.utils.sheet_to_csv(workbook.Sheets[name]!, { blankrows: false });
      return rows.trim() ? `Sheet: ${name}\n${rows}` : "";
    });
    return { text: sheets.filter(Boolean).join("\n\n") };
  }
  const text = new TextDecoder().decode(data);
  return { text: kind === "html" ? stripHtml(text) : text };
}

export function stripHtml(html: string) {
  return html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(p|div|h[1-6]|li|tr)>|<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&amp;/gi, "&");
}

/** One form for all sources: no control characters (Postgres rejects NUL), tidy whitespace. */
export function normalizeText(text: string) {
  return text
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

export async function extractFile(kind: string, data: Buffer): Promise<Extracted> {
  let extracted: Extracted;
  try {
    extracted = await parse(kind, data);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Couldn't read this ${kind.toUpperCase()} file. It may be corrupted or password-protected (${reason.slice(0, 200)}).`);
  }
  const text = normalizeText(extracted.text);
  if (!text) {
    throw new Error(kind === "pdf" ? "No text found. Scanned PDFs need OCR, which isn't supported yet." : "No text could be extracted from the file.");
  }
  return { ...extracted, text };
}

/** Chunks of at most `size` characters, broken at a paragraph, sentence or word where possible. */
export function splitText(text: string, size = 800, overlap = 100) {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    if (end < text.length) {
      const window = text.slice(start, end);
      const cut = ["\n\n", "\n", ". ", " "].map((mark) => window.lastIndexOf(mark) + mark.length).find((at) => at > size / 2);
      if (cut) end = start + cut;
    }
    chunks.push(text.slice(start, end).trim());
    if (end >= text.length) break;
    start = end - overlap;
  }
  return chunks.filter(Boolean);
}
