// Ported from cloudflare-email-worker-handler (src/attachments.ts).
// The Go server applies the same PDF filename rule in internal/attachname.
import type { Attachment } from "postal-mime";

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"
const PDF_MIME = "application/pdf";

/** Shape accepted by `env.EMAIL.send({ attachments })`. */
export type OutgoingAttachment =
  | {
      disposition: "attachment";
      filename: string;
      type: string;
      content: ArrayBuffer;
    }
  | {
      disposition: "inline";
      contentId: string;
      filename: string;
      type: string;
      content: ArrayBuffer;
    };

export interface FixedName {
  from: string | null;
  to: string;
}

export interface AttachmentPlan {
  attachments: OutgoingAttachment[];
  pdfCount: number;
  changedCount: number;
  fixed: FixedName[];
}

/** Split a comma- or whitespace-separated address list, dropping blanks and duplicates. */
export function parseAddressList(value: string | null | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of (value ?? "").split(/[\s,;]+/)) {
    const addr = part.trim();
    if (addr && !seen.has(addr.toLowerCase())) {
      seen.add(addr.toLowerCase());
      out.push(addr);
    }
  }
  return out;
}

const normalizeAddress = (s: string | null | undefined): string =>
  (s ?? "").trim().replace(/^<|>$/g, "").toLowerCase();

/** True when the header From or the envelope MAIL FROM is one of the listed senders. */
export function isListedSender(
  headerFrom: string | null | undefined,
  envelopeFrom: string | null | undefined,
  senders: readonly string[],
): boolean {
  return senders.some((watch) => isWatchedSender(headerFrom, envelopeFrom, watch));
}

/** True when either the header From or the envelope MAIL FROM equals the watched sender. */
export function isWatchedSender(
  headerFrom: string | null | undefined,
  envelopeFrom: string | null | undefined,
  watch: string,
): boolean {
  const target = normalizeAddress(watch);
  if (!target) return false;
  return normalizeAddress(headerFrom) === target || normalizeAddress(envelopeFrom) === target;
}

const normalizeMime = (mime: string | null | undefined): string =>
  (mime ?? "").split(";")[0].trim().toLowerCase();

export function toArrayBuffer(content: ArrayBuffer | Uint8Array | string): ArrayBuffer {
  if (content instanceof ArrayBuffer) return content;
  if (typeof content === "string") return new TextEncoder().encode(content).buffer as ArrayBuffer;
  return content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength) as ArrayBuffer;
}

function hasPdfMagic(content: ArrayBuffer): boolean {
  if (content.byteLength < PDF_MAGIC.length) return false;
  const head = new Uint8Array(content, 0, PDF_MAGIC.length);
  return PDF_MAGIC.every((b, i) => head[i] === b);
}

/** A PDF is anything that starts with "%PDF-" or is labelled application/pdf. */
export function isPdf(content: ArrayBuffer, mimeType: string | null | undefined): boolean {
  return hasPdfMagic(content) || normalizeMime(mimeType) === PDF_MIME;
}

/** Append ".pdf" when the name lacks it (case-insensitive); name unnamed files attachment-N.pdf. */
export function fixPdfFilename(
  filename: string | null | undefined,
  index: number,
): { filename: string; changed: boolean } {
  const name = (filename ?? "").trim();
  if (!name) return { filename: `attachment-${index + 1}.pdf`, changed: true };
  if (/\.pdf$/i.test(name)) return { filename: name, changed: false };
  return { filename: `${name}.pdf`, changed: true };
}

/** Build the outgoing attachment list, renaming PDFs that lack a .pdf suffix. */
export function planAttachments(attachments: readonly Attachment[]): AttachmentPlan {
  const out: OutgoingAttachment[] = [];
  const fixed: FixedName[] = [];
  let pdfCount = 0;

  attachments.forEach((att, index) => {
    const content = toArrayBuffer(att.content);
    let filename = att.filename?.trim() || `attachment-${index + 1}`;
    let type = normalizeMime(att.mimeType) || "application/octet-stream";

    if (isPdf(content, att.mimeType)) {
      pdfCount++;
      const result = fixPdfFilename(att.filename, index);
      if (result.changed) fixed.push({ from: att.filename ?? null, to: result.filename });
      filename = result.filename;
      type = PDF_MIME;
    }

    if (att.disposition === "inline" && att.contentId) {
      out.push({
        disposition: "inline",
        contentId: att.contentId.replace(/^<|>$/g, ""),
        filename,
        type,
        content,
      });
    } else {
      out.push({ disposition: "attachment", filename, type, content });
    }
  });

  return { attachments: out, pdfCount, changedCount: fixed.length, fixed };
}
