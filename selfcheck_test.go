package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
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
