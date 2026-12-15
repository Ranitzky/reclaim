package reclaim

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync/atomic"
	"time"
)

type endpoint func(http.ResponseWriter, *http.Request) error

type App struct {
	store      *store
	handler    http.Handler
	defaults   settings
	now        func() time.Time
	client     *http.Client
	schedule   chan struct{}
	loginGate  chan struct{}
	receiptOCR chan struct{}
	nextLogin  time.Time

	updateAvailable atomic.Bool
}

func Open(dir, zone string, assets fs.FS) (*App, error) {
	defaults := settings{Zone: zone, FirstDays: 7, RepeatDays: 3, Hour: "09:00"}
	if err := validateSettings(defaults); err != nil {
		return nil, err
	}
	s, err := openStore(dir)
	if err != nil {
		return nil, err
	}
	if err = s.prune(); err != nil {
		s.db.Close()
		return nil, err
	}
	app := &App{
		store: s, defaults: defaults, now: time.Now, schedule: make(chan struct{}, 1),
		loginGate: make(chan struct{}, 1), receiptOCR: make(chan struct{}, 1),
		client: &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
	}
	app.handler = app.routes(assets)
	return app, nil
}

func (a *App) Close() error { return a.store.db.Close() }

func (a *App) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'; img-src 'self' blob:")
	a.handler.ServeHTTP(w, r)
}

func (a *App) routes(assets fs.FS) http.Handler {
	mux := http.NewServeMux()
	static := http.FileServerFS(assets)
	mux.Handle("GET /", static)
	mux.HandleFunc("GET /manifest.webmanifest", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/manifest+json")
		static.ServeHTTP(w, r)
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		if err := a.store.db.PingContext(r.Context()); err != nil {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	public := map[string]endpoint{
		"GET /api/bootstrap": a.bootstrap, "POST /api/setup": a.setup,
		"POST /api/login": a.login, "POST /api/logout": a.logout,
	}
	owner := map[string]endpoint{
		"GET /api/update":   a.updateStatus,
		"PUT /api/settings": a.updateSettings, "PATCH /api/settings": a.updateSettings, "PUT /api/access": a.updateAccess,
		"GET /api/tokens": a.tokens, "POST /api/tokens": a.createToken, "DELETE /api/tokens/{id}": a.deleteToken,
		"GET /api/channels": a.channels, "PUT /api/channels/{kind}": a.saveChannel,
		"DELETE /api/channels/{kind}": a.deleteChannel, "POST /api/channels/{kind}/test": a.testChannel,
		"GET /api/export.zip": a.exportArchive, "GET /api/export.csv": a.exportCSV,
		"POST /api/import":                a.importArchive,
		"POST /api/receipts/scan":         a.scanUploadedReceipt,
		"POST /api/attachments/{id}/scan": a.scanSavedReceipt,
	}
	data := map[string]endpoint{
		"GET /api/parcels": a.listParcels, "GET /api/parcels/{id}": a.getParcel,
		"POST /api/parcels": a.createParcel, "PUT /api/parcels/{id}": a.editParcel,
		"DELETE /api/parcels/{id}": a.deleteParcel, "POST /api/parcels/{id}/state": a.changeState,
		"PUT /api/parcels/{id}/reminder":  a.updateReminder,
		"POST /api/parcels/{id}/payments": a.updatePayment, "PUT /api/parcels/{id}/payments/{payment}": a.updatePayment,
		"DELETE /api/parcels/{id}/payments/{payment}": a.updatePayment,
		"POST /api/parcels/{id}/attachments":          a.addAttachments, "DELETE /api/parcels/{id}/attachments/{attachment}": a.removeAttachment,
		"GET /api/attachments/{id}": a.serveAttachment,
	}
	for pattern, handler := range public {
		mux.HandleFunc(pattern, a.wrap(handler, "public"))
	}
	for pattern, handler := range owner {
		mux.HandleFunc(pattern, a.wrap(handler, "owner"))
	}
	for pattern, handler := range data {
		mux.HandleFunc(pattern, a.wrap(handler, "data"))
	}
	return http.NewCrossOriginProtection().Handler(mux)
}

func (a *App) wrap(handler endpoint, role string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if role != "public" {
			allowed, err := a.authorized(r, role == "data")
			if err != nil {
				fail(w, err)
				return
			}
			if !allowed {
				fail(w, problem{401, "unauthorized"})
				return
			}
		}
		if err := handler(w, r); err != nil {
			fail(w, err)
		}
	}
}

func fail(w http.ResponseWriter, err error) {
	p := asProblem(err)
	if p.status == 500 {
		slog.Error("request failed", "error", err)
	}
	writeJSON(w, p.status, map[string]string{"error": p.code})
}

func writeJSON(w http.ResponseWriter, status int, value any) error {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(value); err != nil {
		slog.Debug("write response", "error", err)
	}
	return nil
}

func decode(w http.ResponseWriter, r *http.Request, value any) error {
	return decodeReader(http.MaxBytesReader(w, r.Body, 1<<20), value)
}

func decodeReader(input io.Reader, value any) error {
	d := json.NewDecoder(input)
	d.DisallowUnknownFields()
	if err := d.Decode(value); err != nil {
		return invalid("input")
	}
	if err := d.Decode(new(any)); err != io.EOF {
		return invalid("input")
	}
	return nil
}

func (a *App) config() (settings, error) {
	return loadConfig(a.store, "settings", a.defaults)
}

type parcelView struct {
	parcel
	Due         time.Time  `json:"due"`
	Next        *time.Time `json:"next"`
	Overdue     bool       `json:"overdue"`
	Outstanding *int64     `json:"outstanding"`
	Received    int64      `json:"received"`
	TrackLink   string     `json:"trackLink"`
}

func (a *App) views(items []parcel) ([]parcelView, error) {
	cfg, err := a.config()
	if err != nil {
		return nil, err
	}
	channels, err := a.channelConfig()
	if err != nil {
		return nil, err
	}
	delivered, err := a.delivered()
	if err != nil {
		return nil, err
	}
	now := a.now()
	views := make([]parcelView, 0, len(items))
	for _, p := range items {
		v := parcelView{
			parcel: p, Due: p.due(cfg), Outstanding: p.outstanding(), Received: p.received(), TrackLink: p.trackLink(),
		}
		v.Overdue = p.State == "open" && !now.Before(v.Due)
		if p.State == "open" && !p.Paused {
			next := p.next(cfg, time.Time{})
			if len(channels) > 0 {
				next = time.Time{}
				for kind, ch := range channels {
					candidate := p.next(cfg, delivered[kind][p.ID])
					if ch.RetryAt.After(candidate) {
						candidate = ch.RetryAt
					}
					if next.IsZero() || candidate.Before(next) {
						next = candidate
					}
				}
			}
			v.Next = &next
		}
		views = append(views, v)
	}
	sort.SliceStable(views, func(i, j int) bool {
		x, y := views[i], views[j]
		if x.Overdue != y.Overdue {
			return x.Overdue
		}
		if x.State != "open" && y.State != "open" {
			return x.ClosedAt > y.ClosedAt
		}
		if (x.State == "open") != (y.State == "open") {
			return x.State == "open"
		}
		if !x.Overdue {
			if (x.Next == nil) != (y.Next == nil) {
				return x.Next != nil
			}
			if x.Next != nil && !x.Next.Equal(*y.Next) {
				return x.Next.Before(*y.Next)
			}
		}
		return x.Due.Before(y.Due)
	})
	return views, nil
}

func (a *App) listParcels(w http.ResponseWriter, r *http.Request) error {
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	all, err := a.store.parcels()
	if err != nil {
		return err
	}
	result, err := a.views(all)
	if err != nil {
		return err
	}
	query := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	filter := r.URL.Query().Get("state")
	matches := result[:0]
	for _, p := range result {
		content := strings.ToLower(strings.Join([]string{p.Description, p.Merchant, p.OrderNumber, p.Tracking}, "\n"))
		stateMatches := filter == "" || filter == p.State || (filter == "archive" && p.State != "open") || (filter == "due" && p.Overdue)
		if stateMatches && strings.Contains(content, query) {
			matches = append(matches, p)
		}
	}
	return writeJSON(w, 200, matches)
}

func (a *App) parcelResponse(w http.ResponseWriter, status int, p parcel) error {
	views, err := a.views([]parcel{p})
	if err != nil {
		return err
	}
	return writeJSON(w, status, views[0])
}

func (a *App) getParcel(w http.ResponseWriter, r *http.Request) error {
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	p, err := a.store.get(r.PathValue("id"))
	if err != nil {
		return err
	}
	return a.parcelResponse(w, 200, p)
}

func (a *App) edit(w http.ResponseWriter, r *http.Request, change func(*parcel) error) error {
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	p, err := a.store.get(r.PathValue("id"))
	if err != nil {
		return err
	}
	if revision := r.Header.Get("If-Match"); revision != "" && revision != `"`+p.Revision+`"` {
		return conflict
	}
	if err := change(&p); err != nil {
		return err
	}
	if err := save(a.store.db, &p); err != nil {
		return err
	}
	a.wake()
	return a.parcelResponse(w, 200, p)
}

func parseUploads(w http.ResponseWriter, r *http.Request, required bool) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxRequest)
	if err := r.ParseMultipartForm(1 << 20); err != nil {
		var limit *http.MaxBytesError
		if errors.As(err, &limit) {
			return problem{413, "file_size"}
		}
		return invalid("input")
	}
	if required && len(r.MultipartForm.File["files"]) == 0 && len(r.MultipartForm.Value["attachment"]) == 0 {
		return invalid("attachment")
	}
	return nil
}

func (a *App) upload(p *parcel, r *http.Request) error {
	if r.MultipartForm == nil {
		return nil
	}
	links := r.MultipartForm.Value["attachment"]
	files := r.MultipartForm.File["files"]
	if len(p.Attachments)+len(links)+len(files) > 100 {
		return invalid("attachment")
	}
	if len(links) > 0 {
		all, err := a.store.parcels()
		if err != nil {
			return err
		}
		index := attachmentIndex(all)
		attached := attachmentIndex([]parcel{*p})
		for _, id := range links {
			if _, ok := attached[id]; ok {
				continue
			}
			a, ok := index[id]
			if !ok {
				return notFound
			}
			attached[id] = a
			p.Attachments = append(p.Attachments, a)
		}
	}
	for _, f := range files {
		if f.Size < 1 || f.Size > maxFile {
			return problem{413, "file_size"}
		}
		input, err := f.Open()
		if err != nil {
			return err
		}
		data, err := io.ReadAll(io.LimitReader(input, maxFile+1))
		input.Close()
		if err != nil {
			return err
		}
		name, kind := cleanName(f.Filename), mediaType(data)
		if !acceptedType(kind) || name == "" || len(name) > 255 {
			return invalid("file_type")
		}
		file := attachment{ID: newID(), Hash: digest(data), Name: name, Type: kind}
		if err = a.store.writeBlob(file.Hash, bytes.NewReader(data)); err != nil {
			return err
		}
		p.Attachments = append(p.Attachments, file)
	}
	return nil
}

func releaseUploads(r *http.Request) {
	if r.MultipartForm != nil {
		r.MultipartForm.RemoveAll()
	}
}

func (a *App) createParcel(w http.ResponseWriter, r *http.Request) error {
	d := details{}
	if strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/form-data") {
		defer releaseUploads(r)
		if err := parseUploads(w, r, false); err != nil {
			return err
		}
		if err := decodeReader(strings.NewReader(r.FormValue("parcel")), &d); err != nil {
			return err
		}
	} else if err := decode(w, r, &d); err != nil {
		return err
	}
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	cfg, err := a.config()
	if err != nil {
		return err
	}
	if d.Shipped == "" {
		d.Shipped = cfg.day(a.now())
	}
	if d.Currency == "" {
		d.Currency = "EUR"
	}
	if err = validateDetails(&d); err != nil {
		return err
	}
	p := parcel{ID: newID(), details: d, State: "open", Payments: []payment{}, Attachments: []attachment{}}
	if err = a.upload(&p, r); err != nil {
		a.store.cleanup()
		return err
	}
	if err = save(a.store.db, &p); err != nil {
		a.store.cleanup()
		return err
	}
	a.wake()
	return a.parcelResponse(w, 201, p)
}

func (a *App) editParcel(w http.ResponseWriter, r *http.Request) error {
	var input details
	if err := decode(w, r, &input); err != nil {
		return err
	}
	return a.edit(w, r, func(p *parcel) error {
		if input.Currency != p.Currency && len(p.Payments) > 0 {
			return invalid("currency_payments")
		}
		p.details = input
		if p.Expected != nil {
			p.UnspecifiedFinal = false
		}
		reopenIfShort(p)
		return nil
	})
}

func (a *App) deleteParcel(w http.ResponseWriter, r *http.Request) error {
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	p, err := a.store.get(r.PathValue("id"))
	if err != nil {
		return err
	}
	if revision := r.Header.Get("If-Match"); revision != "" && revision != `"`+p.Revision+`"` {
		return conflict
	}
	if _, err := a.store.db.Exec("DELETE FROM parcels WHERE id = ?", p.ID); err != nil {
		return err
	}
	a.store.cleanup()
	w.WriteHeader(204)
	return nil
}

func (a *App) addAttachments(w http.ResponseWriter, r *http.Request) error {
	defer releaseUploads(r)
	if err := parseUploads(w, r, true); err != nil {
		return err
	}
	err := a.edit(w, r, func(p *parcel) error { return a.upload(p, r) })
	if err != nil {
		a.store.lock.Lock()
		defer a.store.lock.Unlock()
		a.store.cleanup()
	}
	return err
}

func (a *App) removeAttachment(w http.ResponseWriter, r *http.Request) error {
	err := a.edit(w, r, func(p *parcel) error {
		for i, file := range p.Attachments {
			if file.ID == r.PathValue("attachment") {
				p.Attachments = append(p.Attachments[:i], p.Attachments[i+1:]...)
				return nil
			}
		}
		return notFound
	})
	if err == nil {
		a.store.lock.Lock()
		defer a.store.lock.Unlock()
		a.store.cleanup()
	}
	return err
}

func (a *App) openAttachment(id string) (attachment, *os.File, error) {
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	all, err := a.store.parcels()
	if err != nil {
		return attachment{}, nil, err
	}
	entry, ok := attachmentIndex(all)[id]
	if !ok {
		return attachment{}, nil, notFound
	}
	file, err := openBlob(a.store, entry.Hash)
	return entry, file, err
}

func (a *App) serveAttachment(w http.ResponseWriter, r *http.Request) error {
	entry, file, err := a.openAttachment(r.PathValue("id"))
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", entry.Type)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("inline", map[string]string{"filename": filepath.Base(entry.Name)}))
	http.ServeContent(w, r, entry.Name, info.ModTime(), file)
	return nil
}

func reopen(p *parcel) {
	p.State, p.ClosedAt, p.CloseNote = "open", "", ""
	p.UnspecifiedFinal = false
}

func reopenIfShort(p *parcel) {
	if remaining := p.outstanding(); p.State == "refunded" && remaining != nil && *remaining > 0 {
		reopen(p)
	}
}

func (a *App) changeState(w http.ResponseWriter, r *http.Request) error {
	var input struct {
		State       string `json:"state"`
		Note        string `json:"note"`
		Amount      *int64 `json:"amount"`
		BookBalance bool   `json:"bookBalance"`
	}
	if err := decode(w, r, &input); err != nil {
		return err
	}
	return a.edit(w, r, func(p *parcel) error {
		if input.State == "open" {
			reopen(p)
			return nil
		}
		if p.State != "open" {
			return conflict
		}
		cfg, err := a.config()
		if err != nil {
			return err
		}
		today := cfg.day(a.now())
		switch input.State {
		case "waived":
			p.CloseNote = input.Note
		case "refunded":
			amount := input.Amount
			if input.BookBalance {
				amount = p.outstanding()
			}
			if amount != nil {
				if *amount < 0 || *amount > maxAmount {
					return invalid("amount")
				}
				if *amount > 0 {
					p.Payments = append(p.Payments, payment{newID(), *amount, today})
				}
			}
			p.UnspecifiedFinal = p.Expected == nil && amount == nil
			if amount := p.outstanding(); amount != nil && *amount > 0 {
				return invalid("balance")
			}
		default:
			return invalid("state")
		}
		p.State, p.ClosedAt = input.State, today
		return nil
	})
}

func (a *App) updatePayment(w http.ResponseWriter, r *http.Request) error {
	var input payment
	if r.Method != "DELETE" {
		if err := decode(w, r, &input); err != nil {
			return err
		}
	}
	return a.edit(w, r, func(p *parcel) error {
		if r.Method == "POST" {
			input.ID = newID()
			p.Payments = append(p.Payments, input)
			return nil
		}
		for i, entry := range p.Payments {
			if entry.ID != r.PathValue("payment") {
				continue
			}
			if r.Method == "DELETE" {
				p.Payments = append(p.Payments[:i], p.Payments[i+1:]...)
			} else {
				input.ID = entry.ID
				p.Payments[i] = input
			}
			reopenIfShort(p)
			return nil
		}
		return notFound
	})
}

func (a *App) updateReminder(w http.ResponseWriter, r *http.Request) error {
	var input struct {
		Paused bool   `json:"paused"`
		Day    string `json:"day"`
	}
	if err := decode(w, r, &input); err != nil {
		return err
	}
	return a.edit(w, r, func(p *parcel) error {
		if p.State != "open" {
			return conflict
		}
		p.Paused, p.RemindOn = input.Paused, input.Day
		return nil
	})
}

func (a *App) updateSettings(w http.ResponseWriter, r *http.Request) error {
	var payload json.RawMessage
	if err := decode(w, r, &payload); err != nil {
		return err
	}
	if len(payload) == 0 || payload[0] != '{' {
		return invalid("input")
	}
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	var input settings
	if r.Method == http.MethodPatch {
		var err error
		input, err = a.config()
		if err != nil {
			return err
		}
	}
	if err := decodeReader(bytes.NewReader(payload), &input); err != nil {
		return err
	}
	if err := validateSettings(input); err != nil {
		return err
	}
	if err := a.store.putConfig("settings", input); err != nil {
		return err
	}
	a.wake()
	return writeJSON(w, 200, input)
}

func (a *App) wake() {
	select {
	case a.schedule <- struct{}{}:
	default:
	}
}

func (a *App) RunReminders(ctx context.Context) {
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	for {
		if err := a.sendDue(ctx); err != nil && ctx.Err() == nil {
			slog.Error("process reminders", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-a.schedule:
		}
	}
}
