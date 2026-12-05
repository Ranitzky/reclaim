package reclaim

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func appForTest(t *testing.T, dir string, now *time.Time) *App {
	t.Helper()
	app, err := Open(dir, "Europe/Berlin", fstest.MapFS{})
	if err != nil {
		t.Fatal(err)
	}
	app.now = func() time.Time { return *now }
	t.Cleanup(func() { _ = app.Close() })
	return app
}

func request(t *testing.T, app *App, method, path string, body any, headers map[string]string, status int) *httptest.ResponseRecorder {
	t.Helper()
	var input io.Reader
	switch value := body.(type) {
	case []byte:
		input = bytes.NewReader(value)
	case io.Reader:
		input = value
	case nil:
	default:
		content, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		input = bytes.NewReader(content)
	}
	r := httptest.NewRequest(method, path, input)
	for name, value := range headers {
		r.Header.Set(name, value)
	}
	w := httptest.NewRecorder()
	app.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("%s %s: got %d, want %d: %s", method, path, w.Code, status, w.Body)
	}
	return w
}

func result[T any](t *testing.T, w *httptest.ResponseRecorder) T {
	t.Helper()
	var out T
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func openAccess(t *testing.T, app *App) {
	t.Helper()
	request(t, app, "POST", "/api/setup", accessInput{Mode: "open"}, nil, 201)
}

func uploadTest(t *testing.T, app *App, body string) parcelView {
	t.Helper()
	var buffer bytes.Buffer
	m := multipart.NewWriter(&buffer)
	if err := m.WriteField("parcel", body); err != nil {
		t.Fatal(err)
	}
	w, err := m.CreateFormFile("files", "Beleg.pdf")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write([]byte("%PDF-1.7\nreceipt test"))
	_ = m.Close()
	return result[parcelView](t, request(t, app, "POST", "/api/parcels", &buffer, map[string]string{"Content-Type": m.FormDataContentType()}, 201))
}

func TestRefundAndSharedReceipt(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	app := appForTest(t, t.TempDir(), &now)
	openAccess(t, app)
	first := uploadTest(t, app, `{"description":"Winterjacke","expected":10000,"shipped":"2026-11-25","carrier":"DHL","tracking":"00123"}`)
	if !first.Overdue || first.Due.Format(time.RFC3339) != "2026-12-02T09:00:00+01:00" || !strings.Contains(first.TrackLink, "00123") {
		t.Fatalf("unexpected first parcel: %+v", first)
	}
	path := "/api/parcels/" + first.ID
	entry := map[string]any{"amount": 6000, "date": "2026-12-04"}
	partial := result[parcelView](t, request(t, app, "POST", path+"/payments", entry, map[string]string{"If-Match": `"` + first.Revision + `"`}, 200))
	if partial.Outstanding == nil || *partial.Outstanding != 4000 || !partial.Due.Equal(first.Due) {
		t.Fatalf("unexpected partial refund: %+v", partial)
	}
	request(t, app, "POST", path+"/payments", entry, map[string]string{"If-Match": `"` + first.Revision + `"`}, 409)
	refunded := result[parcelView](t, request(t, app, "POST", path+"/state", map[string]any{"state": "refunded", "bookBalance": true}, nil, 200))
	if refunded.State != "refunded" || refunded.Next != nil || len(refunded.Payments) != 2 || refunded.Received != 10000 {
		t.Fatalf("unexpected refund: %+v", refunded)
	}
	corrected := result[parcelView](t, request(t, app, "DELETE", path+"/payments/"+refunded.Payments[1].ID, nil, nil, 200))
	if corrected.State != "open" || corrected.Received != 6000 {
		t.Fatalf("unexpected correction: %+v", corrected)
	}

	second := result[parcelView](t, request(t, app, "POST", "/api/parcels", details{Description: "Schuhe"}, nil, 201))
	var buffer bytes.Buffer
	m := multipart.NewWriter(&buffer)
	_ = m.WriteField("attachment", first.Attachments[0].ID)
	_ = m.Close()
	secondPath := "/api/parcels/" + second.ID
	request(t, app, "POST", secondPath+"/attachments", &buffer, map[string]string{"Content-Type": m.FormDataContentType()}, 200)
	request(t, app, "DELETE", path, nil, nil, 204)
	filePath := "/api/attachments/" + first.Attachments[0].ID
	if file := request(t, app, "GET", filePath, nil, nil, 200); file.Header().Get("Content-Type") != "application/pdf" {
		t.Fatal("incorrect attachment media type")
	}
	request(t, app, "DELETE", secondPath, nil, nil, 204)
	request(t, app, "GET", filePath, nil, nil, 404)
	if _, err := os.Stat(filepath.Join(app.store.dir, first.Attachments[0].Hash)); !os.IsNotExist(err) {
		t.Fatalf("unreferenced receipt file still exists: %v", err)
	}
}

func TestArchiveConflictAndOriginalReceipts(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	from, into := appForTest(t, t.TempDir(), &now), appForTest(t, t.TempDir(), &now)
	openAccess(t, from)
	openAccess(t, into)
	first := uploadTest(t, from, `{"description":"Example","expected":10000,"currency":"CHF"}`)
	export := request(t, from, "GET", "/api/export.zip", nil, nil, 200).Body.Bytes()
	preview := func(app *App) importResult {
		return result[importResult](t, request(t, app, "POST", "/api/import?preview=1", export, nil, 200))
	}
	apply := func(app *App, path string, review importResult, status int) {
		request(t, app, "POST", path, export, map[string]string{"If-Match": `"` + review.Version + `"`}, status)
	}
	review := preview(into)
	if review.New != 1 {
		t.Fatalf("expected new return: %+v", review)
	}
	apply(into, "/api/import", review, 200)
	if check := preview(into); check.Identical != 1 {
		t.Fatalf("expected identical return: %+v", check)
	}
	request(t, into, "GET", "/api/attachments/"+first.Attachments[0].ID, nil, nil, 200)
	parcelPath := "/api/parcels/" + first.ID
	request(t, into, "POST", parcelPath+"/payments", map[string]any{"amount": 3000, "date": "2026-12-04"}, nil, 200)
	apply(into, "/api/import", review, 409)
	review = preview(into)
	if len(review.Conflicts) != 1 || review.Conflicts[0].Local.Payments[0].Amount != 3000 {
		t.Fatalf("unexpected conflict: %+v", review)
	}
	apply(into, "/api/import", review, 200)
	if p := result[parcelView](t, request(t, into, "GET", parcelPath, nil, nil, 200)); p.Received != 3000 {
		t.Fatal("local payment was overwritten")
	}
	apply(into, "/api/import?replace="+first.ID, review, 200)
	if p := result[parcelView](t, request(t, into, "GET", parcelPath, nil, nil, 200)); p.Received != 0 {
		t.Fatal("local payment was preserved despite replacement")
	}
}

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestReminderDeliveryByChannelAfterRestart(t *testing.T) {
	now := time.Date(2026, 3, 29, 8, 0, 0, 0, time.UTC)
	dir := t.TempDir()
	app := appForTest(t, dir, &now)
	openAccess(t, app)
	calls := map[string]int{}
	makeClient := func() *http.Client {
		return &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
			calls[r.URL.Host]++
			status := 200
			body := `{}`
			switch r.URL.Host {
			case "ntfy.example":
				data, _ := io.ReadAll(r.Body)
				if strings.Contains(string(data), "Private merchant") {
					t.Error("default ntfy included merchant name")
				}
			case "hooks.example":
				var n notice
				if err := json.NewDecoder(r.Body).Decode(&n); err != nil || n.Count != 2 || len(n.Returns) != 2 {
					t.Errorf("webhook did not batch returns: %+v %v", n, err)
				}
				if calls[r.URL.Host] == 1 {
					status = 503
				}
			case "api.pushover.net":
				body = `{"status":1}`
				if err := r.ParseForm(); err != nil || r.Form.Get("user") != "user-secret" || r.Form.Get("token") != "app-secret" {
					t.Errorf("invalid Pushover form: %v", err)
				}
			}
			return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}}, nil
		})}
	}
	app.client = makeClient()
	request(t, app, "PUT", "/api/channels/ntfy", map[string]any{"endpoint": "https://ntfy.example/topic"}, nil, 200)
	request(t, app, "PUT", "/api/channels/webhook", map[string]any{"endpoint": "https://hooks.example/return", "details": true}, nil, 200)
	request(t, app, "PUT", "/api/channels/pushover", map[string]any{"user": "user-secret", "token": "app-secret"}, nil, 200)
	for _, description := range []string{"First", "Second"} {
		request(t, app, "POST", "/api/parcels", details{Description: description, Merchant: "Private merchant", Shipped: "2026-03-22"}, nil, 201)
	}
	if err := app.sendDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := app.Close(); err != nil {
		t.Fatal(err)
	}
	now = now.Add(15 * time.Minute)
	app = appForTest(t, dir, &now)
	app.client = makeClient()
	if err := app.sendDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	if calls["ntfy.example"] != 1 || calls["hooks.example"] != 2 || calls["api.pushover.net"] != 1 {
		t.Fatalf("unexpected calls: %v", calls)
	}
}

func TestPasswordAndTokens(t *testing.T) {
	now := time.Now()
	app := appForTest(t, t.TempDir(), &now)
	request(t, app, "GET", "/api/parcels", nil, nil, 401)
	setup := request(t, app, "POST", "/api/setup", accessInput{Mode: "password", Password: "strong test password"}, nil, 201)
	cookie := setup.Result().Cookies()[0]
	browser := map[string]string{"Cookie": cookie.Name + "=" + cookie.Value}
	token := result[map[string]string](t, request(t, app, "POST", "/api/tokens", map[string]string{"label": "test"}, browser, 201))
	bearer := map[string]string{"Authorization": "Bearer " + token["token"]}
	request(t, app, "POST", "/api/parcels", details{Description: "Authorized"}, bearer, 201)
	request(t, app, "GET", "/api/tokens", nil, bearer, 401)
	request(t, app, "DELETE", "/api/tokens/"+token["id"], nil, browser, 204)
	request(t, app, "GET", "/api/parcels", nil, bearer, 401)
	request(t, app, "POST", "/api/logout", nil, browser, 204)
	request(t, app, "GET", "/api/parcels", nil, browser, 401)
	request(t, app, "POST", "/api/login", map[string]string{"password": "strong test password"}, nil, 204)
}

func TestUnknownFinalAmountRemainsExplicit(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	app := appForTest(t, t.TempDir(), &now)
	openAccess(t, app)
	created := result[parcelView](t, request(t, app, "POST", "/api/parcels", details{Description: "Unknown refund"}, nil, 201))
	path := "/api/parcels/" + created.ID
	request(t, app, "POST", path+"/payments", map[string]any{"amount": 2000, "date": "2026-12-03"}, nil, 200)
	closed := result[parcelView](t, request(t, app, "POST", path+"/state", map[string]string{"state": "refunded"}, nil, 200))
	if !closed.UnspecifiedFinal || closed.Received != 2000 || closed.Expected != nil {
		t.Fatalf("unexpected values for an unrecorded final payment: %+v", closed)
	}
	output := request(t, app, "GET", "/api/export.csv", nil, nil, 200)
	if !strings.Contains(output.Body.String(), "final_payment_unknown") || !strings.Contains(output.Body.String(), ",refunded,2026-12-04,true") {
		t.Fatalf("CSV did not identify the unknown final payment: %s", output.Body)
	}
}
