package reclaim

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"log/slog"
	"net/http"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/disintegration/gift"
	"github.com/disintegration/imageorient"
)

type receiptDetails struct {
	Carrier  string `json:"carrier"`
	Tracking string `json:"tracking"`
}

const receiptMaxEdge = 2400

func (a *App) scanUploadedReceipt(w http.ResponseWriter, r *http.Request) error {
	return a.scanReceipt(w, r, r.Body)
}

func (a *App) scanSavedReceipt(w http.ResponseWriter, r *http.Request) error {
	_, file, err := a.openAttachment(r.PathValue("id"))
	if err != nil {
		return err
	}
	defer file.Close()
	return a.scanReceipt(w, r, file)
}

func (a *App) scanReceipt(w http.ResponseWriter, r *http.Request, input io.ReadCloser) error {
	data, err := io.ReadAll(http.MaxBytesReader(w, input, maxFile))
	var limit *http.MaxBytesError
	if errors.As(err, &limit) {
		return problem{http.StatusRequestEntityTooLarge, "file_size"}
	}
	if err != nil {
		return err
	}
	kind := mediaType(data)
	switch kind {
	case "image/jpeg", "image/png":
	default:
		return invalid("file_type")
	}
	config, _, err := image.DecodeConfig(bytes.NewReader(data))
	const maxPixels = 30_000_000
	if err != nil || config.Width < 1 || config.Height < 1 || config.Width > maxPixels/config.Height {
		return invalid("file_type")
	}

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	select {
	case a.receiptOCR <- struct{}{}:
		defer func() { <-a.receiptOCR }()
	case <-ctx.Done():
		return problem{http.StatusServiceUnavailable, "receipt_scan"}
	}

	if kind == "image/jpeg" || config.Width > receiptMaxEdge || config.Height > receiptMaxEdge {
		data, err = normalizeReceiptImage(data)
		if err != nil {
			return invalid("file_type")
		}
	}
	cmd := exec.CommandContext(ctx, "tesseract", "stdin", "stdout", "-l", "deu+eng", "--psm", "11")
	cmd.Env = append(cmd.Environ(), "OMP_THREAD_LIMIT=1")
	cmd.Stdin = bytes.NewReader(data)
	output, err := cmd.Output()
	if err != nil {
		if r.Context().Err() == nil {
			var stderr string
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				stderr = strings.TrimSpace(string(exitErr.Stderr))
			}
			slog.Warn("receipt OCR failed", "error", errors.Join(err, ctx.Err()), "stderr", stderr)
		}
		return problem{http.StatusServiceUnavailable, "receipt_scan"}
	}
	return writeJSON(w, http.StatusOK, parseReceipt(string(output)))
}

func normalizeReceiptImage(data []byte) ([]byte, error) {
	photo, format, err := imageorient.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	if bounds := photo.Bounds(); bounds.Dx() > receiptMaxEdge || bounds.Dy() > receiptMaxEdge {
		resize := gift.New(gift.ResizeToFit(receiptMaxEdge, receiptMaxEdge, gift.LinearResampling))
		scaled := image.NewNRGBA(resize.Bounds(bounds))
		resize.Draw(scaled, photo)
		photo = scaled
	}
	var normalized bytes.Buffer
	if format == "png" {
		encoder := png.Encoder{CompressionLevel: png.BestSpeed}
		err = encoder.Encode(&normalized, photo)
	} else {
		err = jpeg.Encode(&normalized, photo, &jpeg.Options{Quality: 92})
	}
	return normalized.Bytes(), err
}

var (
	receiptCarrier = regexp.MustCompile(`(?i)\b(?:DHL|Hermes|DPD|GLS|UPS)\b`)
	trackingLabel  = regexp.MustCompile(`(?i)\b(?:sendungs[ -]?(?:nummer|nr\.?|id)|paket[ -]?(?:nummer|nr\.?)|(?:tracking|parcel|shipment)[ -]+(?:number|no\.?|id))\s*[:#-]?\s*`)
	shipmentHeader = regexp.MustCompile(`(?i)^(?:sendungsinformationen|shipment information)\s*:?$`)
	shipmentEnd    = regexp.MustCompile(`(?i)^(?:(?:an|von|empfänger|empfaenger|absender|to|from|recipient)\s*:|informationen zur sendung\b|(?:https?://|www\.))`)
	dhlProductLine = regexp.MustCompile(`(?i)^DHL\s+(?:retoure|paket)\b`)
	trackingCode   = regexp.MustCompile(`^(?:[A-Z0-9]+|[0-9]+(?:[ -]+[0-9]+)+)$`)
	trackingJoin   = strings.NewReplacer(" ", "", "-", "")
)

func parseReceipt(text string) receiptDetails {
	var result receiptDetails
	var carrier string
	for _, match := range receiptCarrier.FindAllString(text, -1) {
		match = strings.ToUpper(match)
		if carrier != "" && !strings.EqualFold(match, carrier) {
			carrier = ""
			break
		}
		switch match {
		case "HERMES":
			carrier = "Hermes"
		default:
			carrier = match
		}
	}
	result.Carrier = carrier

	codes := make(map[string]struct{})
	inShipment, afterLabel := false, false
	var previousLine string
	for line := range strings.SplitSeq(text, "\n") {
		line = strings.TrimSpace(line)
		if strings.Trim(line, " .-_=·") == "" {
			continue
		}
		if dhlProductLine.MatchString(line) {
			if code := receiptTrackingCode(previousLine); code != "" {
				codes[code] = struct{}{}
			}
		}
		previousLine = line
		if shipmentHeader.MatchString(line) {
			inShipment, afterLabel = true, false
			continue
		}
		if shipmentEnd.MatchString(line) {
			inShipment, afterLabel = false, false
		}
		if label := trackingLabel.FindStringIndex(line); label != nil {
			line = strings.TrimSpace(line[label[1]:])
			afterLabel = line == ""
			if afterLabel {
				continue
			}
		} else if !inShipment && !afterLabel {
			continue
		}
		afterLabel = false
		if code := receiptTrackingCode(line); code != "" {
			codes[code] = struct{}{}
		}
	}
	if len(codes) == 1 {
		for code := range codes {
			result.Tracking = code
		}
	}
	return result
}

func receiptTrackingCode(line string) string {
	code := strings.ToUpper(line)
	if !trackingCode.MatchString(code) {
		return ""
	}
	code = trackingJoin.Replace(code)
	if len(code) < 8 || len(code) > 34 {
		return ""
	}
	digits := 0
	for i := range len(code) {
		if code[i] >= '0' && code[i] <= '9' {
			digits++
		}
	}
	if digits < 7 {
		return ""
	}
	return code
}
