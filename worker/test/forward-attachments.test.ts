import { describe, expect, it } from "vitest";
import type { Attachment } from "postal-mime";
import { fixPdfFilename, isPdf, isWatchedSender, parseAddressList, planAttachments } from "../src/forward/attachments";

const bytes = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer as ArrayBuffer;
const PDF = bytes("%PDF-1.4\n%%EOF\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).buffer;

describe("isPdf", () => {
  it("detects the %PDF- magic regardless of MIME type", () => {
    expect(isPdf(PDF, "application/octet-stream")).toBe(true);
  });
  it("detects application/pdf even without magic", () => {
    expect(isPdf(bytes("garbage"), "application/pdf")).toBe(true);
  });
  it("normalizes MIME parameters and case", () => {
    expect(isPdf(bytes("x"), ' Application/PDF; name="x"')).toBe(true);
  });
  it("rejects non-PDF content with a non-PDF type", () => {
    expect(isPdf(PNG, "image/png")).toBe(false);
    expect(isPdf(new ArrayBuffer(0), undefined)).toBe(false);
  });
});

describe("fixPdfFilename", () => {
  it.each([
    [null, 0, "attachment-1.pdf", true],
    ["   ", 2, "attachment-3.pdf", true],
    ["Receipt.pdf", 0, "Receipt.pdf", false],
    ["Invoice.PDF", 0, "Invoice.PDF", false],
    ["Receipt-2024-0001", 0, "Receipt-2024-0001.pdf", true],
    ["invoice.bin", 0, "invoice.bin.pdf", true],
    [" My Receipt ", 0, "My Receipt.pdf", true],
  ])("%s -> %s", (input, index, expected, changed) => {
    expect(fixPdfFilename(input, index)).toEqual({ filename: expected, changed });
  });
});

describe("isWatchedSender", () => {
  const watch = "noreply@tm.openai.com";
  it("matches the header From", () => expect(isWatchedSender("noreply@tm.openai.com", "bounce@x.com", watch)).toBe(true));
  it("matches the envelope From", () => expect(isWatchedSender(undefined, "noreply@tm.openai.com", watch)).toBe(true));
  it("is case-insensitive", () => expect(isWatchedSender("NoReply@TM.OpenAI.com", "", watch)).toBe(true));
  it("rejects other senders", () => expect(isWatchedSender("a@b.com", "c@d.com", watch)).toBe(false));
  it("rejects when nothing is watched", () => expect(isWatchedSender("", "", "")).toBe(false));
});

describe("planAttachments", () => {
  const att = (a: Partial<Attachment>): Attachment =>
    ({ filename: null, mimeType: "application/octet-stream", disposition: "attachment", content: new ArrayBuffer(0), ...a }) as Attachment;

  it("renames only PDFs that lack .pdf and leaves other attachments alone", () => {
    const plan = planAttachments([
      att({ filename: "Receipt-2024-0001", mimeType: "application/octet-stream", content: PDF }),
      att({ filename: "Invoice.PDF", mimeType: "application/pdf", content: PDF }),
      att({ filename: "logo", mimeType: "image/png", content: PNG, disposition: "inline", contentId: "<logo@x>" }),
    ]);

    expect(plan.changedCount).toBe(1);
    expect(plan.fixed).toEqual([{ from: "Receipt-2024-0001", to: "Receipt-2024-0001.pdf" }]);
    expect(plan.attachments.map((a) => [a.filename, a.type, a.disposition])).toEqual([
      ["Receipt-2024-0001.pdf", "application/pdf", "attachment"],
      ["Invoice.PDF", "application/pdf", "attachment"],
      ["logo", "image/png", "inline"],
    ]);
    expect(plan.attachments[2]).toMatchObject({ contentId: "logo@x" });
  });

  it("names unnamed PDFs by position", () => {
    const plan = planAttachments([att({ content: PNG, mimeType: "image/png", filename: "a.png" }), att({ content: PDF })]);
    expect(plan.attachments[1].filename).toBe("attachment-2.pdf");
    expect(plan.changedCount).toBe(1);
  });

  it("accepts Uint8Array content", () => {
    const plan = planAttachments([att({ content: new Uint8Array(PDF) as unknown as ArrayBuffer, filename: "r" })]);
    expect(plan.attachments[0].filename).toBe("r.pdf");
    expect(plan.attachments[0].content.byteLength).toBe(PDF.byteLength);
  });
});

describe("parseAddressList", () => {
  it("splits on commas, semicolons and whitespace and drops duplicates", () => {
    expect(parseAddressList(" a@x.com, b@y.com;A@X.com  c@z.com ")).toEqual(["a@x.com", "b@y.com", "c@z.com"]);
  });
  it("returns an empty list for blank input", () => {
    expect(parseAddressList("")).toEqual([]);
    expect(parseAddressList(undefined)).toEqual([]);
  });
});

describe("planAttachments pdfCount", () => {
  it("counts PDFs whether or not they were renamed", () => {
    const mk = (filename: string, content: ArrayBuffer, mimeType: string) =>
      ({ filename, mimeType, disposition: "attachment", content }) as Attachment;
    const plan = planAttachments([mk("ok.pdf", PDF, "application/pdf"), mk("img.png", PNG, "image/png")]);
    expect(plan.pdfCount).toBe(1);
    expect(plan.changedCount).toBe(0);
  });
});
