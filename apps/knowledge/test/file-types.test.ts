import { describe, expect, it } from "vitest";
import { checkFile } from "../src/modules/sources/file-types.js";

const pdf = Buffer.from("%PDF-1.7\n...");

describe("upload checks", () => {
  it("accepts matching extension, type and content", () => {
    expect(checkFile("a.PDF", "application/pdf", pdf)).toBe("pdf");
    expect(checkFile("notes.markdown", "application/octet-stream", Buffer.from("# Hi"))).toBe("md");
  });
  it.each([
    ["a.exe", "application/octet-stream", pdf],
    ["a.pdf", "image/png", pdf],
    ["a.pdf", "application/pdf", Buffer.from("not a pdf")],
    ["a.docx", "application/octet-stream", pdf],
    ["a.txt", "text/plain", Buffer.from([1, 0, 2])],
    ["a.constructor", "text/plain", Buffer.from("x")],
  ])("rejects %s sent as %s", (name, mime, data) => {
    expect(() => checkFile(name, mime, data)).toThrow();
  });
});
