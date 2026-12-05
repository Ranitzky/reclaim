package reclaim

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"unicode"

	_ "github.com/mattn/go-sqlite3"
)

const maxFile = 20 << 20
const maxRequest = 100 << 20
const maxArchive = 1 << 30

type store struct {
	db   *sql.DB
	dir  string
	lock sync.Mutex
}

func openStore(path string) (*store, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(absolute, "attachments")
	if err = os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	dbURL := url.URL{Scheme: "file", Path: filepath.Join(absolute, "reclaim.db")}
	db, err := sql.Open("sqlite3", dbURL.String()+"?_journal_mode=WAL&_synchronous=FULL&_busy_timeout=5000&_foreign_keys=1")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`
		CREATE TABLE IF NOT EXISTS parcels (id TEXT PRIMARY KEY, body BLOB NOT NULL);
		CREATE TABLE IF NOT EXISTS configuration (name TEXT PRIMARY KEY, body BLOB NOT NULL);
		CREATE TABLE IF NOT EXISTS credentials (
			hash TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL,
			label TEXT NOT NULL, expires INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS deliveries (
			channel TEXT NOT NULL, parcel TEXT NOT NULL REFERENCES parcels(id) ON DELETE CASCADE,
			sent INTEGER NOT NULL, PRIMARY KEY (channel, parcel)
		);`)
	if err != nil {
		db.Close()
		return nil, err
	}
	return &store{db: db, dir: dir}, nil
}

func newID() string { return hex.EncodeToString(randomBytes(16)) }

func randomBytes(length int) []byte {
	value := make([]byte, length)
	_, _ = rand.Read(value)
	return value
}

func digest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func loadConfig[T any](s *store, name string, fallback T) (T, error) {
	var body []byte
	err := s.db.QueryRow("SELECT body FROM configuration WHERE name = ?", name).Scan(&body)
	if err == sql.ErrNoRows {
		return fallback, nil
	}
	if err != nil {
		return fallback, err
	}
	err = json.Unmarshal(body, &fallback)
	return fallback, err
}

func (s *store) putConfig(name string, value any) error {
	return putConfig(s.db, name, value)
}

func putConfig(db executor, name string, value any) error {
	body, err := json.Marshal(value)
	if err != nil {
		return err
	}
	_, err = db.Exec("INSERT INTO configuration VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET body=excluded.body", name, body)
	return err
}

func (s *store) parcels() ([]parcel, error) {
	rows, err := s.db.Query("SELECT body FROM parcels ORDER BY id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	values := []parcel{}
	for rows.Next() {
		var p parcel
		var body []byte
		if err = rows.Scan(&body); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(body, &p); err != nil {
			return nil, err
		}
		values = append(values, p)
	}
	return values, rows.Err()
}

func (s *store) get(id string) (parcel, error) {
	var p parcel
	var body []byte
	err := s.db.QueryRow("SELECT body FROM parcels WHERE id = ?", id).Scan(&body)
	if err == sql.ErrNoRows {
		return p, notFound
	}
	if err != nil {
		return p, err
	}
	err = json.Unmarshal(body, &p)
	return p, err
}

type executor interface {
	Exec(query string, args ...any) (sql.Result, error)
}

func save(db executor, p *parcel) error {
	if err := validateParcel(p); err != nil {
		return err
	}
	p.Revision = newID()
	body, err := json.Marshal(p)
	if err != nil {
		return err
	}
	_, err = db.Exec("INSERT INTO parcels VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", p.ID, body)
	return err
}

func cleanName(name string) string {
	name = filepath.Base(strings.ReplaceAll(name, "\\", "/"))
	name = strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, name))
	if name == "." || name == ".." || name == "/" {
		return ""
	}
	return name
}

func mediaType(data []byte) string {
	if len(data) >= 12 && string(data[4:8]) == "ftyp" {
		switch string(data[8:12]) {
		case "heic", "heix", "hevc", "hevx":
			return "image/heic"
		case "mif1", "msf1":
			return "image/heif"
		case "avif", "avis":
			return "image/avif"
		}
	}
	return http.DetectContentType(data)
}

func acceptedType(value string) bool {
	switch value {
	case "image/jpeg", "image/png", "image/webp", "image/gif", "image/avif", "image/heic", "image/heif", "application/pdf":
		return true
	}
	return false
}

func (s *store) writeBlob(hash string, input io.Reader) (err error) {
	dest := filepath.Join(s.dir, hash)
	if _, err := os.Stat(dest); err == nil {
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	file, err := os.CreateTemp(s.dir, ".upload-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = io.Copy(file, input)
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = os.Rename(file.Name(), dest); err != nil {
		return err
	}
	dir, err := os.Open(s.dir)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func attachmentIndex(parcels []parcel) map[string]attachment {
	index := map[string]attachment{}
	for _, p := range parcels {
		for _, a := range p.Attachments {
			index[a.ID] = a
		}
	}
	return index
}

// Reclaim only removes blobs after a successful database commit or after a
// failed write. A subsequent startup also removes files left by interruptions.
func (s *store) prune() error {
	all, err := s.parcels()
	if err != nil {
		return err
	}
	keep := map[string]bool{}
	for _, a := range attachmentIndex(all) {
		keep[a.Hash] = true
	}
	files, err := os.ReadDir(s.dir)
	if err != nil {
		return err
	}
	for _, file := range files {
		name := file.Name()
		if !keep[name] && (validHex(name, 64) || strings.HasPrefix(name, ".upload-")) {
			if err := os.Remove(filepath.Join(s.dir, name)); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *store) cleanup() {
	if err := s.prune(); err != nil {
		slog.Error("clean up attachments", "error", err)
	}
}

func sortedKeys[V any](values map[string]V) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func openBlob(s *store, hash string) (*os.File, error) {
	file, err := os.Open(filepath.Join(s.dir, hash))
	if err != nil {
		return nil, fmt.Errorf("open stored attachment: %w", err)
	}
	return file, nil
}
