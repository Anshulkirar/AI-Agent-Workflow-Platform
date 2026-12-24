import { AppError } from "../../errors.js";

/** What browsers and clients call each type. They disagree, so the content is checked as well. */
const kinds = {
  pdf: { mime: ["application/pdf"] },
  docx: { mime: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"] },
  xlsx: { mime: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"] },
  txt: { mime: ["text/plain"] },
  md: { mime: ["text/markdown", "text/x-markdown", "text/plain"] },
  csv: { mime: ["text/csv", "text/plain", "application/csv", "application/vnd.ms-excel"] },
  json: { mime: ["application/json", "text/json", "text/plain"] },
  html: { mime: ["text/html", "text/plain"] },
} as const;

export type FileKind = keyof typeof kinds;
const aliases: Record<string, FileKind> = { markdown: "md", htm: "html" };

const unsupported = (message: string) => new AppError(415, "UNSUPPORTED_MEDIA_TYPE", message);

function looksLike(kind: FileKind, data: Buffer) {
  if (kind === "pdf") return data.subarray(0, 1024).includes("%PDF-");
  // Word and Excel files are zip archives holding a word/ or xl/ folder.
  if (kind === "docx" || kind === "xlsx") {
    return data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) && data.includes(kind === "docx" ? "word/" : "xl/");
  }
  // Text formats: no NUL bytes, and valid UTF-8.
  if (data.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data);
    return true;
  } catch {
    return false;
  }
}

/** Returns the file's kind, or throws if its extension, declared type and content don't agree. */
export function checkFile(filename: string, mimetype: string, data: Buffer): FileKind {
  const extension = filename.split(".").pop()?.toLowerCase() ?? "";
  const kind = (Object.hasOwn(kinds, extension) ? extension : aliases[extension]) as FileKind | undefined;
  if (!kind) throw unsupported(`Unsupported file type. Use ${Object.keys(kinds).join(", ")}.`);
  if (mimetype !== "application/octet-stream" && !(kinds[kind].mime as readonly string[]).includes(mimetype)) {
    throw unsupported(`The file is sent as "${mimetype}", which doesn't match .${extension}.`);
  }
  if (!data.length) throw new AppError(400, "BAD_REQUEST", "The file is empty.");
  if (!looksLike(kind, data)) throw unsupported(`The content isn't a valid .${extension} file. It may be corrupted or renamed.`);
  return kind;
}
