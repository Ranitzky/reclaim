package reclaim

import (
	"bytes"
	"image"
	"image/jpeg"
	"image/png"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestNormalizeReceiptJPEGUsesCameraOrientation(t *testing.T) {
	// A JPEG APP1 EXIF segment with orientation 6 (rotate 90 degrees clockwise).
	exif := []byte{
		0xff, 0xe1, 0x00, 0x22, 'E', 'x', 'i', 'f', 0, 0,
		'M', 'M', 0, 42, 0, 0, 0, 8,
		0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0,
	}
	for _, tt := range []struct {
		name        string
		input, want image.Point
	}{
		{name: "small image", input: image.Pt(16, 8), want: image.Pt(8, 16)},
		{name: "large image", input: image.Pt(3200, 1600), want: image.Pt(1200, 2400)},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var jpegFile bytes.Buffer
			if err := jpeg.Encode(&jpegFile, image.NewGray(image.Rectangle{Max: tt.input}), nil); err != nil {
				t.Fatal(err)
			}
			data := append([]byte{0xff, 0xd8}, exif...)
			data = append(data, jpegFile.Bytes()[2:]...)
			normalized, err := normalizeReceiptImage(data)
			if err != nil {
				t.Fatal(err)
			}
			config, err := jpeg.DecodeConfig(bytes.NewReader(normalized))
			if err != nil {
				t.Fatal(err)
			}
			if got := image.Pt(config.Width, config.Height); got != tt.want {
				t.Fatalf("got %v, want upright JPEG with size %v", got, tt.want)
			}
		})
	}
}

func TestParseReceipt(t *testing.T) {
	tests := []struct {
		name string
		text string
		want receiptDetails
	}{
		{
			name: "unlabeled DHL number in shipment information",
			text: "Deutsche Post AG\n87654321 6543 14.12.2026 14:34\nSendungsinformationen:\n. . . . .\n001234567890\nDHL Retoure / Paket GK\nAn:\nBeispiel Retourencenter\n9876543210\nwww.dhl.de/sendungsverfolgung",
			want: receiptDetails{Carrier: "DHL", Tracking: "001234567890"},
		},
		{
			name: "DHL product line when the heading is illegible",
			text: "Deutsche Post AG\n87654321 6543 14.12.2026 14:34\n001234567890\n\nDHL Retoure / Paket GK\nAn:\nBeispiel Retourencenter",
			want: receiptDetails{Carrier: "DHL", Tracking: "001234567890"},
		},
		{
			name: "labeled alphanumeric number",
			text: "UPS\nTracking No.: 1Z999AA10123456784",
			want: receiptDetails{Carrier: "UPS", Tracking: "1Z999AA10123456784"},
		},
		{
			name: "labeled number on the next line",
			text: "Hermes\nSendungsnr.:\n\n1234 5678 9012",
			want: receiptDetails{Carrier: "Hermes", Tracking: "123456789012"},
		},
		{
			name: "multiple shipments",
			text: "DPD\nSendungsinformationen:\n1234567890\nRetoure\n9876543210\nRetoure",
			want: receiptDetails{Carrier: "DPD"},
		},
		{
			name: "unrelated references",
			text: "GLS\nAuftragsnummer: 9876543210\n01234567890123",
			want: receiptDetails{Carrier: "GLS"},
		},
		{
			name: "ambiguous carrier",
			text: "DHL / Hermes / DHL\nSendungsnummer: 001234567890",
			want: receiptDetails{Tracking: "001234567890"},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := parseReceipt(tt.text); got != tt.want {
				t.Fatalf("got %+v, want %+v", got, tt.want)
			}
		})
	}
}

func TestScanReceiptRequiresAccessAndValidImage(t *testing.T) {
	now := time.Now()
	app := appForTest(t, t.TempDir(), &now)
	headers := map[string]string{"Content-Type": "image/png"}
	data := []byte("%PDF-1.7\nreceipt")
	request(t, app, "POST", "/api/receipts/scan", data, headers, http.StatusUnauthorized)
	openAccess(t, app)
	request(t, app, "POST", "/api/receipts/scan", data, headers, http.StatusBadRequest)
}

func TestScanReceiptDownscalesPNGAndLogsTesseractFailure(t *testing.T) {
	dir := t.TempDir()
	input := filepath.Join(dir, "ocr-input")
	t.Setenv("PATH", dir)
	t.Setenv("RECLAIM_TEST_OCR_INPUT", input)
	script := `#!/bin/sh
/bin/cat > "$RECLAIM_TEST_OCR_INPUT"
echo "Failed to load language data" >&2
exit 1
`
	if err := os.WriteFile(filepath.Join(dir, "tesseract"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	now := time.Now()
	app := appForTest(t, t.TempDir(), &now)
	openAccess(t, app)
	var photo bytes.Buffer
	if err := png.Encode(&photo, image.NewGray(image.Rect(0, 0, 3200, 1600))); err != nil {
		t.Fatal(err)
	}
	headers := map[string]string{"Content-Type": "image/png"}
	response := request(t, app, "POST", "/api/receipts/scan", &photo, headers, http.StatusServiceUnavailable)
	if got := result[map[string]string](t, response)["error"]; got != "receipt_scan" {
		t.Fatalf("got error %q, want receipt_scan", got)
	}
	if log := logs.String(); !strings.Contains(log, "level=WARN") ||
		!strings.Contains(log, "exit status 1") || !strings.Contains(log, "Failed to load language data") {
		t.Fatalf("missing OCR diagnostics in %q", log)
	}
	scanned, err := os.ReadFile(input)
	if err != nil {
		t.Fatal(err)
	}
	config, err := png.DecodeConfig(bytes.NewReader(scanned))
	if err != nil {
		t.Fatal(err)
	}
	if config.Width != 2400 || config.Height != 1200 {
		t.Fatalf("got %dx%d, want 2400x1200 PNG", config.Width, config.Height)
	}
}
