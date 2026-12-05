package reclaim

import (
	"archive/zip"
	"bytes"
	"encoding/csv"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"
)

const maxManifest = 32 << 20

type archive struct {
	Version int      `json:"version"`
	Parcels []parcel `json:"parcels"`
}

func (a *App) exportArchive(w http.ResponseWriter, r *http.Request) error {
	file, err := os.CreateTemp("", "reclaim-export-*.zip")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := a.writeArchive(file); err != nil {
		return err
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="reclaim.zip"`)
	if _, err := io.Copy(w, file); err != nil {
		slog.Debug("stream export", "error", err)
	}
	return nil
}

func (a *App) writeArchive(output io.Writer) error {
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	items, err := a.store.parcels()
	if err != nil {
		return err
	}
	manifest, err := json.Marshal(archive{1, items})
	if err != nil {
		return err
	}
	if len(manifest) > maxManifest {
		return problem{413, "archive_size"}
	}
	zipper := zip.NewWriter(output)
	jsonFile, err := zipper.Create("returns.json")
	if err != nil {
		return err
	}
	if _, err = jsonFile.Write(manifest); err != nil {
		return err
	}
	written := map[string]bool{}
	total := int64(len(manifest))
	for _, item := range items {
		for _, entry := range item.Attachments {
			if written[entry.Hash] {
				continue
			}
			file, err := openBlob(a.store, entry.Hash)
			if err != nil {
				return err
			}
			n, err := writeZipBlob(zipper, entry, file)
			file.Close()
			if err != nil {
				return err
			}
			total += n
			if total > maxArchive-(1<<20) {
				return problem{413, "archive_size"}
			}
			written[entry.Hash] = true
		}
	}
	return zipper.Close()
}

func writeZipBlob(zipper *zip.Writer, entry attachment, file *os.File) (int64, error) {
	target, err := zipper.CreateHeader(&zip.FileHeader{Name: "attachments/" + entry.Hash, Method: zip.Store})
	if err != nil {
		return 0, err
	}
	return io.Copy(target, file)
}

func csvSafe(value string) string {
	trimmed := strings.TrimLeft(value, " \t\r\n")
	if len(trimmed) != 0 && strings.ContainsRune("=+-@", rune(trimmed[0])) {
		return "'" + value
	}
	return value
}

func (a *App) exportCSV(w http.ResponseWriter, r *http.Request) error {
	items, err := a.store.parcels()
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="reclaim.csv"`)
	out := csv.NewWriter(w)
	_ = out.Write([]string{"id", "shipped", "merchant", "description", "order_number", "carrier", "tracking", "currency", "expected_minor", "received_minor", "status", "closed", "final_payment_unknown"})
	for _, p := range items {
		expected, received := "", ""
		if p.Expected != nil {
			expected = strconv.FormatInt(*p.Expected, 10)
		}
		if len(p.Payments) > 0 {
			received = strconv.FormatInt(p.received(), 10)
		}
		_ = out.Write([]string{p.ID, p.Shipped, csvSafe(p.Merchant), csvSafe(p.Description), csvSafe(p.OrderNumber), csvSafe(p.Carrier), csvSafe(p.Tracking), p.Currency, expected, received, p.State, p.ClosedAt, strconv.FormatBool(p.UnspecifiedFinal)})
	}
	out.Flush()
	return nil
}

type importConflict struct {
	Local    parcel `json:"local"`
	Incoming parcel `json:"incoming"`
}

type importResult struct {
	Version   string           `json:"version"`
	New       int              `json:"new"`
	Identical int              `json:"identical"`
	Conflicts []importConflict `json:"conflicts"`
	Imported  int              `json:"imported"`
}

type importBundle struct {
	manifest archive
	blobs    map[string]*zip.File
}

func readBundle(input *os.File, size int64) (importBundle, error) {
	z, err := zip.NewReader(input, size)
	if err != nil || len(z.File) > 25000 {
		return importBundle{}, invalid("archive")
	}
	out := importBundle{blobs: map[string]*zip.File{}}
	var manifest *zip.File
	var total uint64
	for _, file := range z.File {
		if file.UncompressedSize64 > maxManifest || total+file.UncompressedSize64 > maxArchive {
			return out, problem{413, "archive_size"}
		}
		total += file.UncompressedSize64
		switch {
		case file.Name == "returns.json" && manifest == nil:
			manifest = file
		case strings.HasPrefix(file.Name, "attachments/") && validHex(path.Base(file.Name), 64) &&
			file.Name == "attachments/"+path.Base(file.Name) && out.blobs[path.Base(file.Name)] == nil:
			out.blobs[path.Base(file.Name)] = file
		default:
			return out, invalid("archive")
		}
	}
	if manifest == nil {
		return out, invalid("archive")
	}
	reader, err := manifest.Open()
	if err != nil {
		return out, invalid("archive")
	}
	err = decodeReader(io.LimitReader(reader, maxManifest+1), &out.manifest)
	reader.Close()
	if err != nil || out.manifest.Version != 1 || out.manifest.Parcels == nil || len(out.manifest.Parcels) > 20000 {
		return out, invalid("archive")
	}
	ids, attachments, blobs := map[string]bool{}, map[string]attachment{}, map[string]string{}
	for i := range out.manifest.Parcels {
		p := &out.manifest.Parcels[i]
		if err := validateParcel(p); err != nil || ids[p.ID] {
			return out, invalid("archive")
		}
		ids[p.ID] = true
		if p.Payments == nil {
			p.Payments = []payment{}
		}
		if p.Attachments == nil {
			p.Attachments = []attachment{}
		}
		for _, entry := range p.Attachments {
			if previous, ok := attachments[entry.ID]; ok && previous != entry {
				return out, invalid("archive")
			}
			if prior, ok := blobs[entry.Hash]; ok && prior != entry.Type {
				return out, invalid("archive")
			}
			attachments[entry.ID], blobs[entry.Hash] = entry, entry.Type
		}
	}
	if len(blobs) != len(out.blobs) {
		return out, invalid("archive")
	}
	for hash, kind := range blobs {
		data, err := readZipBlob(out.blobs[hash])
		if err != nil || digest(data) != hash || mediaType(data) != kind {
			return out, invalid("archive")
		}
	}
	return out, nil
}

func readZipBlob(file *zip.File) ([]byte, error) {
	if file == nil || file.UncompressedSize64 > maxFile {
		return nil, invalid("archive")
	}
	reader, err := file.Open()
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	return io.ReadAll(io.LimitReader(reader, maxFile+1))
}

func compareParcel(first, second parcel) bool {
	first.Revision, second.Revision = "", ""
	x, _ := json.Marshal(first)
	y, _ := json.Marshal(second)
	return bytes.Equal(x, y)
}

func (a *App) importArchive(w http.ResponseWriter, r *http.Request) error {
	file, err := os.CreateTemp("", "reclaim-import-*.zip")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	size, err := io.Copy(file, http.MaxBytesReader(w, r.Body, maxArchive))
	if err != nil {
		return problem{413, "archive_size"}
	}
	bundle, err := readBundle(file, size)
	if err != nil {
		return err
	}
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	local, err := a.store.parcels()
	if err != nil {
		return err
	}
	existing := map[string]parcel{}
	for _, p := range local {
		existing[p.ID] = p
	}
	localAttachments := attachmentIndex(local)
	result := importResult{Conflicts: []importConflict{}}
	selection := map[string]bool{}
	for _, id := range r.URL.Query()["replace"] {
		selection[id] = true
	}
	var affected []parcel
	var revisions []string
	for _, incoming := range bundle.manifest.Parcels {
		for _, entry := range incoming.Attachments {
			if current, ok := localAttachments[entry.ID]; ok && current != entry {
				return invalid("archive")
			}
		}
		current, found := existing[incoming.ID]
		revisions = append(revisions, current.Revision)
		switch {
		case !found:
			result.New++
			affected = append(affected, incoming)
		case compareParcel(current, incoming):
			result.Identical++
		default:
			result.Conflicts = append(result.Conflicts, importConflict{current, incoming})
			if selection[incoming.ID] {
				affected = append(affected, incoming)
			}
		}
	}
	fingerprint, err := json.Marshal(struct {
		Manifest archive
		Current  []string
	}{bundle.manifest, revisions})
	if err != nil {
		return err
	}
	result.Version = digest(fingerprint)
	if r.URL.Query().Get("preview") == "1" {
		return writeJSON(w, 200, result)
	}
	if r.Header.Get("If-Match") != `"`+result.Version+`"` {
		return conflict
	}
	if err := a.applyImport(bundle, affected); err != nil {
		a.store.cleanup()
		return err
	}
	a.store.cleanup()
	a.wake()
	result.Imported = len(affected)
	return writeJSON(w, 200, result)
}

func (a *App) applyImport(bundle importBundle, items []parcel) error {
	written := map[string]bool{}
	for _, p := range items {
		for _, entry := range p.Attachments {
			if written[entry.Hash] {
				continue
			}
			data, err := readZipBlob(bundle.blobs[entry.Hash])
			if err != nil {
				return err
			}
			if err = a.store.writeBlob(entry.Hash, bytes.NewReader(data)); err != nil {
				return err
			}
			written[entry.Hash] = true
		}
	}
	tx, err := a.store.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, p := range items {
		if err := save(tx, &p); err != nil {
			return err
		}
	}
	return tx.Commit()
}
