package attachname

import "testing"

func TestIsPDF(t *testing.T) {
	tests := []struct {
		name    string
		content []byte
		mime    string
		want    bool
	}{
		{"magic with octet-stream", []byte("%PDF-1.7\n..."), "application/octet-stream", true},
		{"mime only", nil, "application/pdf", true},
		{"mime with params and case", []byte("x"), "Application/PDF; name=x", true},
		{"neither", []byte("hello"), "text/plain", false},
		{"short content", []byte("%PD"), "", false},
	}
	for _, tt := range tests {
		if got := IsPDF(tt.content, tt.mime); got != tt.want {
			t.Errorf("%s: IsPDF = %v, want %v", tt.name, got, tt.want)
		}
	}
}

func TestFixPDFFilename(t *testing.T) {
	tests := []struct {
		in      string
		index   int
		want    string
		changed bool
	}{
		{"Receipt-2024-0001", 0, "Receipt-2024-0001.pdf", true},
		{"invoice.bin", 0, "invoice.bin.pdf", true},
		{"report.pdf", 0, "report.pdf", false},
		{"REPORT.PDF", 0, "REPORT.PDF", false},
		{"  padded.pdf  ", 0, "padded.pdf", false},
		{"", 2, "attachment-3.pdf", true},
		{"   ", 0, "attachment-1.pdf", true},
	}
	for _, tt := range tests {
		got, changed := FixPDFFilename(tt.in, tt.index)
		if got != tt.want || changed != tt.changed {
			t.Errorf("FixPDFFilename(%q, %d) = (%q, %v), want (%q, %v)", tt.in, tt.index, got, changed, tt.want, tt.changed)
		}
	}
}
