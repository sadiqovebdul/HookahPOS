package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func runSelfCheck(t *testing.T, h http.Handler) map[string]selfCheck {
	t.Helper()
	rec := do(h, "POST", "/api/selfcheck", `{}`, map[string]string{"Content-Type": "application/json"})
	if rec.Code != 200 {
		t.Fatalf("selfcheck: %d %s", rec.Code, rec.Body)
	}
	var out struct {
		Checks []selfCheck `json:"checks"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	m := map[string]selfCheck{}
	for _, c := range out.Checks {
		m[c.ID] = c
	}
	return m
}

func TestSelfCheck(t *testing.T) {
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.Contains(r.URL.Path, "bot111111:BAD"):
			_, _ = w.Write([]byte(`{"ok":false,"description":"Unauthorized"}`))
		case strings.HasSuffix(r.URL.Path, "/getMe"):
			_, _ = w.Write([]byte(`{"ok":true,"result":{"id":1}}`))
		case strings.Contains(r.URL.Path, "/777000111222333"): // WhatsApp phone number lookup
			if r.Header.Get("Authorization") != "Bearer GOODTOKENGOODTOKENGOODTOKEN" {
				w.WriteHeader(401)
				return
			}
			_, _ = w.Write([]byte(`{"display_phone_number":"+994"}`))
		default: // GitHub latest release
			_, _ = w.Write([]byte(`{"tag_name":"v9.9.9"}`))
		}
	}))
	defer stub.Close()
	oldTg, oldWa, oldRel := telegramBase, whatsappBase, releaseAPI
	telegramBase, whatsappBase, releaseAPI = stub.URL, stub.URL, stub.URL+"/latest"
	defer func() { telegramBase, whatsappBase, releaseAPI = oldTg, oldWa, oldRel }()

	a, h := newTestApp(t)
	m := runSelfCheck(t, h)
	for _, id := range []string{"disk", "write", "db", "license", "backupdir", "github", "telegram", "whatsapp"} {
		if _, ok := m[id]; !ok {
			t.Fatalf("missing check %q: %+v", id, m)
		}
	}
	if m["write"].Status != "ok" || m["db"].Status != "ok" || m["github"].Status != "ok" || m["github"].Detail != "v9.9.9" {
		t.Fatalf("basic checks: %+v", m)
	}
	if m["disk"].Status == "" || m["disk"].Detail == "" {
		t.Fatalf("disk: %+v", m["disk"])
	}
	if m["telegram"].Status != "skip" || m["whatsapp"].Status != "skip" || m["backupdir"].Status != "skip" {
		t.Fatalf("unconfigured services must be skipped: %+v", m)
	}
	// the temp file used for the write test is cleaned up
	if matches, _ := filepath.Glob(filepath.Join(a.dir, ".selfcheck.tmp")); len(matches) != 0 {
		t.Fatalf("temp file left behind: %v", matches)
	}

	a.mu.Lock()
	a.cfg.TelegramToken = "123456789:AAEabcdefghijklmnopqrstuvwxyz_12345"
	a.cfg.WhatsappToken, a.cfg.WhatsappPhoneID = "GOODTOKENGOODTOKENGOODTOKEN", "777000111222333"
	a.mu.Unlock()
	m = runSelfCheck(t, h)
	if m["telegram"].Status != "ok" || m["whatsapp"].Status != "ok" {
		t.Fatalf("working services: %+v", m)
	}
	a.mu.Lock()
	a.cfg.TelegramToken = "111111:BADaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	a.cfg.WhatsappToken = "WRONGTOKENWRONGTOKENWRONG"
	a.mu.Unlock()
	m = runSelfCheck(t, h)
	if m["telegram"].Status != "bad" || !strings.Contains(m["telegram"].Detail, "Unauthorized") || m["whatsapp"].Status != "bad" {
		t.Fatalf("refused services must be bad: %+v", m)
	}
	// a token must never be echoed back
	rec := do(h, "POST", "/api/selfcheck", `{}`, map[string]string{"Content-Type": "application/json"})
	if strings.Contains(rec.Body.String(), "WRONGTOKEN") || strings.Contains(rec.Body.String(), "BADaaaa") {
		t.Fatalf("token leaked: %s", rec.Body)
	}
	// GET is refused
	if rec := do(h, "GET", "/api/selfcheck", "", nil); rec.Code != 405 {
		t.Fatalf("GET must be refused: %d", rec.Code)
	}
}

func TestSupportReport(t *testing.T) {
	t.Setenv("HOOKAHPOS_TELEGRAM_BASE", "http://127.0.0.1:1") // never talk to the real Telegram from a test
	a, h := newTestApp(t)
	secret := "123456789:AAH" + strings.Repeat("x", 32)
	a.mu.Lock()
	a.cfg.TelegramToken = secret
	a.cfg.MobileToken = "mobsecret12"
	a.mu.Unlock()
	log := "2026/12/01 10:00:00 sending with " + secret + "\n2026/12/01 10:00:01 link http://x/#mobsecret12\n"
	for i := 0; i < 300; i++ {
		log += fmt.Sprintf("line %d\n", i)
	}
	if err := os.WriteFile(filepath.Join(a.dir, "HookahPOS.log"), []byte(log), 0o600); err != nil {
		t.Fatal(err)
	}
	rec := do(h, "GET", "/api/support-report", "", nil)
	if rec.Code != 200 {
		t.Fatalf("status %d", rec.Code)
	}
	var out struct{ Text string }
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"Версия: " + version, "Проверка системы", "db: ", "line 299"} {
		if !strings.Contains(out.Text, want) {
			t.Errorf("report misses %q", want)
		}
	}
	if strings.Contains(out.Text, "line 10\n") {
		t.Error("only the tail of the log belongs in the report")
	}
	if strings.Contains(out.Text, secret) || strings.Contains(out.Text, "mobsecret12") || strings.Contains(out.Text, "AAHxxxx") {
		t.Error("secrets must be masked in the report")
	}
	if rec := do(h, "POST", "/api/support-report", `{}`, map[string]string{"Content-Type": "application/json"}); rec.Code != 405 {
		t.Errorf("POST must be refused, got %d", rec.Code)
	}
}

func TestGitHubForbiddenIsExplained(t *testing.T) {
	reset := time.Now().Add(40 * time.Minute).Unix()
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-RateLimit-Remaining", "0")
		w.Header().Set("X-RateLimit-Reset", strconv.FormatInt(reset, 10))
		http.Error(w, `{"message":"API rate limit exceeded"}`, http.StatusForbidden)
	}))
	defer api.Close()
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/releases/tag/v7.7.7", http.StatusFound)
	}))
	defer web.Close()
	oldAPI, oldPage := releaseAPI, releasePage
	defer func() { releaseAPI, releasePage = oldAPI, oldPage }()
	releaseAPI, releasePage = api.URL, web.URL+"/releases/latest"
	a, _ := newTestApp(t)

	// API limit used up, public page reachable: the check passes and tells why
	c := a.checkGitHub()
	if c.Status != "ok" || !strings.Contains(c.Detail, "v7.7.7") || !strings.Contains(c.Detail, "ограничил") {
		t.Fatalf("limit + reachable site: %+v", c)
	}
	// both closed: a warning that names the reason and the time to retry
	releasePage = "http://127.0.0.1:1/x"
	c = a.checkGitHub()
	want := time.Unix(reset, 0).Format("15:04")
	if c.Status != "warn" || !strings.Contains(c.Detail, want) {
		t.Fatalf("limit + unreachable site: %+v (want time %s)", c, want)
	}
	// a plain 403 (provider/antivirus) gets its own explanation
	api2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Error(w, "blocked", http.StatusForbidden) }))
	defer api2.Close()
	releaseAPI = api2.URL
	if c = a.checkGitHub(); c.Status != "warn" || !strings.Contains(c.Detail, "403") || !strings.Contains(c.Detail, "провайдер") {
		t.Fatalf("plain 403: %+v", c)
	}
}

func TestUpdateCheckSurvivesGitHubAPILimit(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-RateLimit-Remaining", "0")
		http.Error(w, "limit", http.StatusForbidden)
	}))
	defer api.Close()
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/releases/tag/v8.1.0", http.StatusFound)
	}))
	defer web.Close()
	oldAPI, oldPage, oldBase := releaseAPI, releasePage, releaseDownloadBase
	defer func() { releaseAPI, releasePage, releaseDownloadBase = oldAPI, oldPage, oldBase }()
	releaseAPI, releasePage, releaseDownloadBase = api.URL, web.URL+"/releases/latest", "https://example.test/dl"
	rel, err := fetchLatestRelease()
	if err != nil {
		t.Fatal(err)
	}
	setup, sums := setupAsset(rel)
	if rel.Tag != "v8.1.0" || setup == nil || sums == nil ||
		setup.URL != "https://example.test/dl/v8.1.0/HookahPOS_Setup_8.1.0_x64.exe" || sums.URL != "https://example.test/dl/v8.1.0/SHA256SUMS.txt" {
		t.Fatalf("fallback release wrong: %+v", rel)
	}
}
