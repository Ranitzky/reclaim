package reclaim

import (
	"crypto/pbkdf2"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"net/http"
	"strings"
	"time"
)

const cookieName = "reclaim_session"

type access struct {
	Mode string
	Salt []byte
	Key  []byte
}

type accessInput struct {
	Mode     string `json:"mode"`
	Password string `json:"password"`
	Current  string `json:"current"`
}

func (a *App) access() (access, error) {
	return loadConfig(a.store, "access", access{})
}

func passwordKey(password string, salt []byte) []byte {
	key, err := pbkdf2.Key(sha256.New, password, salt, 600_000, 32)
	if err != nil {
		panic(err)
	}
	return key
}

func (a access) matches(password string) bool {
	return len(password) <= 1024 && subtle.ConstantTimeCompare(a.Key, passwordKey(password, a.Salt)) == 1
}

func newAccess(input accessInput) (access, error) {
	switch input.Mode {
	case "open":
		return access{Mode: input.Mode}, nil
	case "password":
		if len([]rune(input.Password)) < 8 || len(input.Password) > 1024 {
			return access{}, invalid("password")
		}
		salt := randomBytes(16)
		return access{input.Mode, salt, passwordKey(input.Password, salt)}, nil
	default:
		return access{}, invalid("input")
	}
}

func (a *App) authorized(r *http.Request, acceptToken bool) (bool, error) {
	cfg, err := a.access()
	if err != nil || cfg.Mode == "" {
		return false, err
	}
	if header := r.Header.Get("Authorization"); header != "" {
		parts := strings.Fields(header)
		if !acceptToken || len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
			return false, nil
		}
		return a.validCredential(parts[1], "token")
	}
	if cfg.Mode == "open" {
		return true, nil
	}
	cookie, err := r.Cookie(cookieName)
	if err != nil {
		return false, nil
	}
	return a.validCredential(cookie.Value, "session")
}

func (a *App) validCredential(raw, kind string) (bool, error) {
	if !validHex(raw, 64) {
		return false, nil
	}
	var id string
	err := a.store.db.QueryRow("SELECT id FROM credentials WHERE hash = ? AND kind = ? AND (expires = 0 OR expires > ?)",
		digest([]byte(raw)), kind, a.now().Unix()).Scan(&id)
	if err == sql.ErrNoRows {
		return false, nil
	}
	return err == nil, err
}

func (a *App) issueCredential(kind, label string, expires int64) (string, string, error) {
	return issue(a.store.db, kind, label, expires)
}

func issue(db executor, kind, label string, expires int64) (string, string, error) {
	raw, id := hex.EncodeToString(randomBytes(32)), newID()
	_, err := db.Exec("INSERT INTO credentials VALUES (?, ?, ?, ?, ?)", digest([]byte(raw)), id, kind, label, expires)
	return raw, id, err
}

func (a *App) session(w http.ResponseWriter, r *http.Request) error {
	if _, err := a.store.db.Exec("DELETE FROM credentials WHERE kind = 'session' AND expires <= ?", a.now().Unix()); err != nil {
		return err
	}
	expires := a.now().Add(30 * 24 * time.Hour)
	raw, _, err := a.issueCredential("session", "", expires.Unix())
	if err != nil {
		return err
	}
	setSessionCookie(w, r, raw, expires)
	return nil
}

func setSessionCookie(w http.ResponseWriter, r *http.Request, raw string, expires time.Time) {
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: raw, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode,
		Secure: secureRequest(r), Expires: expires})
}

func secureRequest(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

func (a *App) bootstrap(w http.ResponseWriter, r *http.Request) error {
	cfg, err := a.access()
	if err != nil {
		return err
	}
	allowed, err := a.authorized(r, false)
	if err != nil {
		return err
	}
	s := a.defaults
	if allowed {
		s, err = a.config()
		if err != nil {
			return err
		}
	}
	return writeJSON(w, 200, map[string]any{
		"setup": cfg.Mode == "", "authorized": allowed, "mode": cfg.Mode,
		"settings": s, "today": s.day(a.now()), "currencies": currencies,
	})
}

func (a *App) setup(w http.ResponseWriter, r *http.Request) error {
	var input accessInput
	if err := decode(w, r, &input); err != nil {
		return err
	}
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	old, err := a.access()
	if err != nil {
		return err
	}
	if old.Mode != "" {
		return conflict
	}
	cfg, err := newAccess(input)
	if err != nil {
		return err
	}
	if err = a.saveAccess(w, r, cfg); err != nil {
		return err
	}
	return writeJSON(w, 201, map[string]string{"mode": cfg.Mode})
}

func (a *App) login(w http.ResponseWriter, r *http.Request) error {
	var input struct {
		Password string `json:"password"`
	}
	if err := decode(w, r, &input); err != nil {
		return err
	}
	select {
	case a.loginGate <- struct{}{}:
		defer func() { <-a.loginGate }()
	default:
		return problem{429, "login_wait"}
	}
	if time.Now().Before(a.nextLogin) {
		return problem{429, "login_wait"}
	}
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	cfg, err := a.access()
	if err != nil {
		return err
	}
	if cfg.Mode != "password" || !cfg.matches(input.Password) {
		a.nextLogin = time.Now().Add(2 * time.Second)
		return problem{401, "login"}
	}
	if err = a.session(w, r); err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}

func (a *App) logout(w http.ResponseWriter, r *http.Request) error {
	if cookie, err := r.Cookie(cookieName); err == nil {
		if _, err = a.store.db.Exec("DELETE FROM credentials WHERE kind = 'session' AND hash = ?", digest([]byte(cookie.Value))); err != nil {
			return err
		}
	}
	http.SetCookie(w, &http.Cookie{Name: cookieName, Path: "/", MaxAge: -1, HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: secureRequest(r)})
	w.WriteHeader(204)
	return nil
}

func (a *App) updateAccess(w http.ResponseWriter, r *http.Request) error {
	var input accessInput
	if err := decode(w, r, &input); err != nil {
		return err
	}
	a.store.lock.Lock()
	defer a.store.lock.Unlock()
	old, err := a.access()
	if err != nil {
		return err
	}
	if old.Mode == "password" && !old.matches(input.Current) {
		return invalid("login")
	}
	cfg, err := newAccess(input)
	if err != nil {
		return err
	}
	if err := a.saveAccess(w, r, cfg); err != nil {
		return err
	}
	return writeJSON(w, 200, map[string]string{"mode": cfg.Mode})
}

func (a *App) saveAccess(w http.ResponseWriter, r *http.Request, cfg access) error {
	tx, err := a.store.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = putConfig(tx, "access", cfg); err != nil {
		return err
	}
	if _, err = tx.Exec("DELETE FROM credentials WHERE kind = 'session'"); err != nil {
		return err
	}
	var raw string
	expires := a.now().Add(30 * 24 * time.Hour)
	if cfg.Mode == "password" {
		raw, _, err = issue(tx, "session", "", expires.Unix())
		if err != nil {
			return err
		}
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	if raw != "" {
		setSessionCookie(w, r, raw, expires)
	}
	return nil
}

type tokenInfo struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

func (a *App) tokens(w http.ResponseWriter, r *http.Request) error {
	rows, err := a.store.db.Query("SELECT id, label FROM credentials WHERE kind = 'token' ORDER BY label, id")
	if err != nil {
		return err
	}
	defer rows.Close()
	values := []tokenInfo{}
	for rows.Next() {
		var entry tokenInfo
		if err = rows.Scan(&entry.ID, &entry.Label); err != nil {
			return err
		}
		values = append(values, entry)
	}
	if err = rows.Err(); err != nil {
		return err
	}
	return writeJSON(w, 200, values)
}

func (a *App) createToken(w http.ResponseWriter, r *http.Request) error {
	var input struct {
		Label string `json:"label"`
	}
	if err := decode(w, r, &input); err != nil {
		return err
	}
	input.Label = strings.TrimSpace(input.Label)
	if input.Label == "" || len(input.Label) > 200 {
		return invalid("input")
	}
	raw, id, err := a.issueCredential("token", input.Label, 0)
	if err != nil {
		return err
	}
	return writeJSON(w, 201, map[string]string{"token": raw, "id": id, "label": input.Label})
}

func (a *App) deleteToken(w http.ResponseWriter, r *http.Request) error {
	if _, err := a.store.db.Exec("DELETE FROM credentials WHERE kind = 'token' AND id = ?", r.PathValue("id")); err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}
