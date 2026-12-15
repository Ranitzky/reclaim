package reclaim

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestUpdateChecks(t *testing.T) {
	revision := strings.Repeat("a", 40)
	installed := "sha256:" + strings.Repeat("1", 64)
	var latest atomic.Value
	latest.Store(installed)
	var checks atomic.Int32
	client := &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		w := httptest.NewRecorder()
		if r.URL.Scheme != "https" || r.URL.Host != "ghcr.io" {
			t.Errorf("unexpected registry URL %s", r.URL)
		}
		if r.URL.Path == "/token" {
			checks.Add(1)
			if r.Method != http.MethodGet || r.URL.Query().Get("scope") != "repository:ranitzky/reclaim:pull" {
				t.Errorf("unexpected token request: %s %s", r.Method, r.URL)
			}
			_, _ = w.WriteString(`{"token":"public-registry-token"}`)
		} else {
			if r.Method != http.MethodHead || r.Header.Get("Authorization") != "Bearer public-registry-token" || r.Header.Get("Accept") == "" {
				t.Errorf("unexpected manifest request: %s %s", r.Method, r.URL)
			}
			switch r.URL.Path {
			case "/v2/ranitzky/reclaim/manifests/sha-" + revision:
				w.Header().Set("Docker-Content-Digest", installed)
			case "/v2/ranitzky/reclaim/manifests/latest":
				digest := latest.Load().(string)
				if digest == "" {
					w.WriteHeader(http.StatusServiceUnavailable)
				} else {
					w.Header().Set("Docker-Content-Digest", digest)
				}
			default:
				t.Errorf("unexpected manifest path %s", r.URL.Path)
				w.WriteHeader(http.StatusNotFound)
			}
		}
		return w.Result(), nil
	})}
	a := &App{client: client}
	// A local build returns without needing a registry client.
	(&App{}).CheckForUpdates(t.Context(), "")
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		go a.CheckForUpdates(ctx, revision)
		synctest.Wait()
		if checks.Load() != 1 || a.updateAvailable.Load() {
			t.Fatal("the first check should find that the installed image is current")
		}
		latest.Store("sha256:" + strings.Repeat("2", 64))
		time.Sleep(6*time.Hour - time.Second)
		synctest.Wait()
		if checks.Load() != 1 {
			t.Fatal("the next check ran before six hours elapsed")
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if checks.Load() != 2 || !a.updateAvailable.Load() {
			t.Fatal("the second check should find an update")
		}
		latest.Store("")
		time.Sleep(6 * time.Hour)
		synctest.Wait()
		if checks.Load() != 3 || !a.updateAvailable.Load() {
			t.Fatal("a failed check should keep the last known status")
		}
		latest.Store(installed)
		time.Sleep(6 * time.Hour)
		synctest.Wait()
		if checks.Load() != 4 || a.updateAvailable.Load() {
			t.Fatal("matching digests should clear the update status")
		}
	})
}

func TestUpdateStatusRequiresAccess(t *testing.T) {
	now := time.Now()
	app := appForTest(t, t.TempDir(), &now)
	request(t, app, "GET", "/api/update", nil, nil, http.StatusUnauthorized)
	openAccess(t, app)
	app.updateAvailable.Store(true)
	response := request(t, app, "GET", "/api/update", nil, nil, http.StatusOK)
	if response.Header().Get("Cache-Control") != "no-store" || !result[map[string]bool](t, response)["available"] {
		t.Fatal("expected current update status with caching disabled")
	}
}
