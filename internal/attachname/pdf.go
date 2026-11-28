// Package attachname normalises attachment filenames so that downloads open
// in the right application.
//
// Some senders (OpenAI receipts from noreply@tm.openai.com, for one) attach
// PDFs named "Receipt-2024-0001" with no extension, or with no name at all.
// The rule matches the cloudflare-email-worker-handler Worker: a PDF whose
// name does not end in ".pdf" (any case) gets ".pdf" appended, and an unnamed
// PDF is called "attachment-N.pdf".
package attachname

import (
	"bytes"
	"mime"
	"strconv"
	"strings"
)

// PDFMimeType is the media type given to every attachment detected as a PDF.
const PDFMimeType = "application/pdf"

var pdfMagic = []byte("%PDF-")

// IsPDF reports whether an attachment is a PDF: its content starts with
// "%PDF-" or its media type is application/pdf. content may be nil when only
// the stored media type is known.
func IsPDF(content []byte, mimeType string) bool {
	return bytes.HasPrefix(content, pdfMagic) || normalizeMime(mimeType) == PDFMimeType
}

// FixPDFFilename returns name with ".pdf" appended when it lacks that suffix,
// or "attachment-<index+1>.pdf" when name is blank. changed reports whether
// the result differs from the trimmed input.
func FixPDFFilename(name string, index int) (fixed string, changed bool) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "attachment-" + strconv.Itoa(index+1) + ".pdf", true
	}
	if strings.HasSuffix(strings.ToLower(name), ".pdf") {
		return name, false
	}
	return name + ".pdf", true
}

func normalizeMime(mimeType string) string {
	if mediaType, _, err := mime.ParseMediaType(mimeType); err == nil {
		return strings.ToLower(mediaType)
	}
	return strings.ToLower(strings.TrimSpace(strings.SplitN(mimeType, ";", 2)[0]))
}
