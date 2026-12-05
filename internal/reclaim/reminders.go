package reclaim

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type channel struct {
	Endpoint string    `json:"endpoint"`
	Token    string    `json:"token"`
	User     string    `json:"user"`
	Details  bool      `json:"details"`
	Error    string    `json:"error,omitempty"`
	RetryAt  time.Time `json:"retryAt"`
	Version  string    `json:"version"`
}

type channelView struct {
	Details bool   `json:"details"`
	Error   string `json:"error,omitempty"`
}

func (a *App) channelConfig() (map[string]channel, error) {
	return loadConfig(a.store, "channels", map[string]channel{})
}

func (a *App) channels(w http.ResponseWriter, r *http.Request) error {
	cfg, err := a.channelConfig()
	if err != nil {
		return err
	}
	result := map[string]channelView{}
	for kind, ch := range cfg {
		result[kind] = channelView{Details: ch.Details, Error: ch.Error}
	}
	return writeJSON(w, 200, result)
}

func (a *App) saveChannel(w http.ResponseWriter, r *http.Request) error {
	var input struct {
		Endpoint string `json:"endpoint"`
		Token    string `json:"token"`
		User     string `json:"user"`
		Details  bool   `json:"details"`
		Clear    bool   `json:"clearToken"`
	}
	if err := decode(w, r, &input); err != nil {
		return err
	}
	kind := r.PathValue("kind")
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	values, err := a.channelConfig()
	if err != nil {
		return err
	}
	ch := values[kind]
	ch.Details, ch.Error, ch.RetryAt, ch.Version = input.Details, "", time.Time{}, newID()
	if input.Endpoint != "" {
		ch.Endpoint = strings.TrimSpace(input.Endpoint)
	}
	if input.Token != "" || input.Clear {
		ch.Token = strings.TrimSpace(input.Token)
	}
	if input.User != "" {
		ch.User = strings.TrimSpace(input.User)
	}
	if len(ch.Token) > 1024 || len(ch.User) > 1024 || len(ch.Endpoint) > 4096 || strings.ContainsAny(ch.Token, "\r\n") {
		return invalid("channel")
	}
	switch kind {
	case "ntfy", "webhook":
		if !httpURL(ch.Endpoint) {
			return invalid("channel")
		}
	case "pushover":
		if ch.Token == "" || ch.User == "" {
			return invalid("channel")
		}
	default:
		return notFound
	}
	values[kind] = ch
	if err := a.store.putConfig("channels", values); err != nil {
		return err
	}
	a.wake()
	return writeJSON(w, 200, channelView{Details: ch.Details})
}

func (a *App) deleteChannel(w http.ResponseWriter, r *http.Request) error {
	kind := r.PathValue("kind")
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	values, err := a.channelConfig()
	if err != nil {
		return err
	}
	delete(values, kind)
	body, err := json.Marshal(values)
	if err != nil {
		return err
	}
	tx, err := a.store.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec("UPDATE configuration SET body = ? WHERE name = 'channels'", body); err != nil {
		return err
	}
	if _, err := tx.Exec("DELETE FROM deliveries WHERE channel = ?", kind); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}

func (a *App) delivered() (map[string]map[string]time.Time, error) {
	rows, err := a.store.db.Query("SELECT channel, parcel, sent FROM deliveries")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := map[string]map[string]time.Time{}
	for rows.Next() {
		var kind, id string
		var sent int64
		if err = rows.Scan(&kind, &id, &sent); err != nil {
			return nil, err
		}
		if result[kind] == nil {
			result[kind] = map[string]time.Time{}
		}
		result[kind][id] = time.Unix(sent, 0)
	}
	return result, rows.Err()
}

type noticeParcel struct {
	Merchant    string `json:"merchant,omitempty"`
	Outstanding *int64 `json:"outstanding"`
	Currency    string `json:"currency"`
}

type notice struct {
	Title   string         `json:"title"`
	Message string         `json:"message"`
	Count   int            `json:"count"`
	Returns []noticeParcel `json:"returns,omitempty"`
	Test    bool           `json:"test,omitempty"`
}

func makeNotice(items []parcel, details, german bool) notice {
	n := notice{Title: "Reclaim", Count: len(items), Test: len(items) == 0}
	switch {
	case n.Test && german:
		n.Message = "Dein Benachrichtigungskanal funktioniert."
	case n.Test:
		n.Message = "Your notification channel is working."
	case german && n.Count == 1:
		n.Message = "Für eine Retoure ist eine Erinnerung fällig."
	case n.Count == 1:
		n.Message = "One return needs your attention."
	case german:
		n.Message = fmt.Sprintf("Für %d Retouren ist eine Erinnerung fällig.", n.Count)
	default:
		n.Message = fmt.Sprintf("%d returns need your attention.", n.Count)
	}
	if details {
		for _, p := range items {
			value := noticeParcel{p.Merchant, p.outstanding(), p.Currency}
			n.Returns = append(n.Returns, value)
			line := strings.Join(strings.Fields(p.Merchant), " ")
			if value.Outstanding != nil {
				if line != "" {
					line += " · "
				}
				line += moneyString(*value.Outstanding, p.Currency, german)
			}
			if line != "" {
				n.Message += "\n" + line
			}
		}
	}
	return n
}

func (a *App) send(ctx context.Context, kind string, ch channel, n notice) string {
	var body io.Reader
	target, contentType := ch.Endpoint, "application/json"
	switch kind {
	case "ntfy":
		body = strings.NewReader(n.Message)
		contentType = "text/plain; charset=utf-8"
	case "pushover":
		target = "https://api.pushover.net/1/messages.json"
		contentType = "application/x-www-form-urlencoded"
		message := []rune(n.Message)
		if len(message) > 1024 {
			message = append(message[:1023], '…')
		}
		values := url.Values{"token": {ch.Token}, "user": {ch.User}, "title": {n.Title}, "message": {string(message)}}
		body = strings.NewReader(values.Encode())
	case "webhook":
		data, err := json.Marshal(n)
		if err != nil {
			return "channel"
		}
		body = bytes.NewReader(data)
	default:
		return "channel"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, body)
	if err != nil {
		return "channel"
	}
	req.Header.Set("Content-Type", contentType)
	if kind == "ntfy" {
		req.Header.Set("Title", n.Title)
	}
	if kind != "pushover" && ch.Token != "" {
		req.Header.Set("Authorization", "Bearer "+ch.Token)
	}
	res, err := a.client.Do(req)
	if err != nil {
		return "network"
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Sprintf("HTTP %d", res.StatusCode)
	}
	if kind == "pushover" {
		var result struct{ Status int }
		if err := json.NewDecoder(io.LimitReader(res.Body, 8192)).Decode(&result); err != nil || result.Status != 1 {
			return "channel"
		}
	} else {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 8192))
	}
	return ""
}

func (a *App) testChannel(w http.ResponseWriter, r *http.Request) error {
	kind := r.PathValue("kind")
	channels, err := a.channelConfig()
	if err != nil {
		return err
	}
	ch, ok := channels[kind]
	if !ok {
		return notFound
	}
	cfg, err := a.config()
	if err != nil {
		return err
	}
	failure := a.send(r.Context(), kind, ch, makeNotice(nil, false, cfg.Language == "de"))
	if err := a.recordSend(kind, ch, failure, nil, false); err != nil {
		return err
	}
	return writeJSON(w, 200, channelView{Details: ch.Details, Error: failure})
}

func (a *App) dueBatch(kind string) (channel, settings, []parcel, error) {
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	channels, err := a.channelConfig()
	if err != nil {
		return channel{}, settings{}, nil, err
	}
	ch, exists := channels[kind]
	now := a.now()
	if !exists || ch.RetryAt.After(now) {
		return ch, settings{}, nil, nil
	}
	cfg, err := a.config()
	if err != nil {
		return ch, cfg, nil, err
	}
	items, err := a.store.parcels()
	if err != nil {
		return ch, cfg, nil, err
	}
	delivered, err := a.delivered()
	if err != nil {
		return ch, cfg, nil, err
	}
	due := items[:0]
	for _, p := range items {
		if p.State == "open" && !p.Paused && !p.next(cfg, delivered[kind][p.ID]).After(now) {
			due = append(due, p)
		}
	}
	return ch, cfg, due, nil
}

func (a *App) sendDue(ctx context.Context) error {
	channels, err := a.channelConfig()
	if err != nil {
		return err
	}
	for _, kind := range sortedKeys(channels) {
		ch, cfg, due, err := a.dueBatch(kind)
		if err != nil {
			return err
		}
		if len(due) == 0 || ctx.Err() != nil {
			continue
		}
		failure := a.send(ctx, kind, ch, makeNotice(due, ch.Details, cfg.Language == "de"))
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := a.recordSend(kind, ch, failure, due, true); err != nil {
			return err
		}
	}
	return nil
}

func (a *App) recordSend(kind string, before channel, failure string, sent []parcel, scheduled bool) error {
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	values, err := a.channelConfig()
	if err != nil {
		return err
	}
	ch, exists := values[kind]
	if !exists || before.Version != ch.Version {
		return nil
	}
	ch.Error = failure
	now := a.now()
	if scheduled || failure == "" {
		ch.RetryAt = time.Time{}
		if failure != "" {
			ch.RetryAt = now.Add(15 * time.Minute)
		}
	}
	values[kind] = ch
	body, err := json.Marshal(values)
	if err != nil {
		return err
	}
	tx, err := a.store.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec("UPDATE configuration SET body = ? WHERE name = 'channels'", body); err != nil {
		return err
	}
	if failure == "" {
		for _, p := range sent {
			_, err := tx.Exec(`INSERT INTO deliveries(channel, parcel, sent)
				SELECT ?, id, ? FROM parcels WHERE id = ?
				ON CONFLICT(channel, parcel) DO UPDATE SET sent=excluded.sent`, kind, now.Unix(), p.ID)
			if err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}
